//! Disk-first Ogg Opus archive pipeline.
//!
//! OS callbacks only convert samples into a preallocated SPSC ring and send a
//! best-effort wake signal. Encoding, muxing, flushing and fsync all happen on
//! the dedicated archive thread.

use super::opus_writer::OggOpusWriter;
use std::fs::{self, OpenOptions};
use std::io::{Read, Seek, SeekFrom, Write};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{mpsc, Arc};
use std::thread::{self, JoinHandle};
use std::time::Duration;

use super::audio::{
    create_realtime_ring, RealtimeTrackSink, SourceFormat, StreamingAudioResampler,
};
use crate::record::AudioTrackKind;

pub const ARCHIVE_SAMPLE_RATE: u32 = 48_000;
#[cfg(test)]
const OPUS_FRAME_SAMPLES: usize = 960;
const ARCHIVE_RING_SECONDS: usize = 4;
#[derive(Debug)]
pub struct ArchiveResult {
    pub track: AudioTrackKind,
    pub media_samples_48k: u64,
    pub size_bytes: u64,
    pub overrun_samples: u64,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct RecoveredArchive {
    pub media_samples_48k: u64,
    pub size_bytes: u64,
    pub repaired: bool,
}

pub struct TrackArchiveHandle {
    pub track: AudioTrackKind,
    pub sink: RealtimeTrackSink,
    stop: Arc<AtomicBool>,
    worker: Option<JoinHandle<Result<ArchiveResult, String>>>,
}

impl TrackArchiveHandle {
    pub fn start(
        track: AudioTrackKind,
        path: PathBuf,
        format: SourceFormat,
    ) -> Result<Self, String> {
        let format = format.validate()?;
        if let Some(parent) = path.parent() {
            fs::create_dir_all(parent)
                .map_err(|error| format!("create archive directory: {error}"))?;
        }
        let ring = create_realtime_ring(format, ARCHIVE_RING_SECONDS)?;
        let sink = ring.sink;
        let stop = ring.stop;
        let overrun_samples = ring.overrun_samples;
        let consumer = ring.consumer;
        let wake_rx = ring.wake_rx;
        let stop_for_worker = stop.clone();
        let path_for_worker = path.clone();
        let worker = thread::Builder::new()
            .name(format!("record-archive-{track:?}"))
            .spawn(move || {
                run_archive_worker(
                    track,
                    path_for_worker,
                    format,
                    consumer,
                    stop_for_worker,
                    overrun_samples,
                    wake_rx,
                )
            })
            .map_err(|error| format!("spawn archive worker: {error}"))?;
        Ok(Self {
            track,
            sink,
            stop,
            worker: Some(worker),
        })
    }

    pub fn finish(mut self) -> Result<ArchiveResult, String> {
        self.sink.set_accepting(false);
        self.stop.store(true, Ordering::Release);
        self.sink.wake_worker();
        self.worker
            .take()
            .ok_or_else(|| "archive worker already joined".to_string())?
            .join()
            .map_err(|_| "archive worker panicked".to_string())?
    }
}

fn run_archive_worker(
    track: AudioTrackKind,
    path: PathBuf,
    format: SourceFormat,
    mut consumer: super::audio::RealtimeTrackReader,
    stop: Arc<AtomicBool>,
    overrun_samples: Arc<AtomicU64>,
    wake_rx: mpsc::Receiver<()>,
) -> Result<ArchiveResult, String> {
    let output_channels = if format.channels == 1 { 1 } else { 2 };
    let mut writer = OggOpusWriter::create(&path, output_channels)?;
    let mut resampler = StreamingAudioResampler::new(format, ARCHIVE_SAMPLE_RATE, output_channels)?;
    let input_channels = format.channels as usize;
    let input_samples = (8_192 / input_channels).max(1) * input_channels;
    let mut input = vec![0.0_f32; input_samples];
    let mut encoded = Vec::with_capacity(16_384);

    loop {
        if stop.load(Ordering::Acquire) {
            consumer.finish_input();
        }
        let count = consumer.pop_slice(&mut input);
        if count > 0 {
            resampler.process(&input[..count], &mut encoded)?;
            writer.push_interleaved(&encoded)?;
            encoded.clear();
            continue;
        }
        if stop.load(Ordering::Acquire) && consumer.is_empty() {
            break;
        }
        let _ = wake_rx.recv_timeout(Duration::from_millis(20));
    }

    resampler.finish(&mut encoded)?;
    writer.push_interleaved(&encoded)?;
    let media_samples_48k = writer.finish()?;
    let size_bytes = fs::symlink_metadata(&path)
        .map_err(|error| format!("inspect finalized archive: {error}"))?
        .len();
    Ok(ArchiveResult {
        track,
        media_samples_48k,
        size_bytes,
        overrun_samples: overrun_samples.load(Ordering::Relaxed),
    })
}

/// Recovers a crash-truncated archive to the last complete, CRC-valid Ogg
/// page and marks that page as EOS. The scan is page-bounded and never reads
/// the full recording into memory.
pub fn recover_ogg_opus_archive(path: &Path) -> Result<Option<RecoveredArchive>, String> {
    let metadata = fs::symlink_metadata(path)
        .map_err(|error| format!("inspect Ogg Opus recovery source: {error}"))?;
    if metadata.file_type().is_symlink() || !metadata.is_file() {
        return Err("Ogg Opus recovery source is not a regular file".to_string());
    }
    let original_len = metadata.len();
    let mut file = OpenOptions::new()
        .read(true)
        .write(true)
        .open(path)
        .map_err(|error| format!("open Ogg Opus recovery source: {error}"))?;
    let mut offset = 0_u64;
    let mut serial = None;
    let mut expected_sequence = 0_u32;
    let mut pre_skip = None;
    let mut last_data_page: Option<(u64, Vec<u8>, u64, bool)> = None;

    while offset < original_len {
        if original_len - offset < 27 {
            break;
        }
        file.seek(SeekFrom::Start(offset))
            .map_err(|error| format!("seek Ogg recovery page: {error}"))?;
        let mut header = [0_u8; 27];
        file.read_exact(&mut header)
            .map_err(|error| format!("read Ogg recovery header: {error}"))?;
        if &header[..4] != b"OggS" || header[4] != 0 {
            if offset == 0 {
                return Err("invalid Ogg capture pattern/version".to_string());
            }
            break;
        }
        let segment_count = header[26] as usize;
        let mut lacing = vec![0_u8; segment_count];
        if file.read_exact(&mut lacing).is_err() {
            break;
        }
        let body_len = lacing.iter().map(|value| *value as usize).sum::<usize>();
        let page_len = 27_usize
            .checked_add(segment_count)
            .and_then(|length| length.checked_add(body_len))
            .ok_or_else(|| "Ogg recovery page length overflow".to_string())?;
        if original_len - offset < page_len as u64 {
            break;
        }
        let mut page = Vec::with_capacity(page_len);
        page.extend_from_slice(&header);
        page.extend_from_slice(&lacing);
        page.resize(page_len, 0);
        file.read_exact(&mut page[27 + segment_count..])
            .map_err(|error| format!("read Ogg recovery page body: {error}"))?;
        let stored_crc = u32::from_le_bytes(page[22..26].try_into().unwrap());
        page[22..26].fill(0);
        let computed_crc = ogg_crc(&page);
        page[22..26].copy_from_slice(&stored_crc.to_le_bytes());
        if stored_crc != computed_crc {
            if offset == 0 {
                return Err("invalid first Ogg page checksum".to_string());
            }
            break;
        }
        let page_serial = u32::from_le_bytes(page[14..18].try_into().unwrap());
        let page_sequence = u32::from_le_bytes(page[18..22].try_into().unwrap());
        if serial.is_some_and(|known| known != page_serial) || page_sequence != expected_sequence {
            if offset == 0 {
                return Err("invalid first Ogg stream identity".to_string());
            }
            break;
        }
        serial = Some(page_serial);
        expected_sequence = expected_sequence.saturating_add(1);
        let body_start = 27 + segment_count;
        if page_sequence == 0 {
            let body = &page[body_start..];
            if body.len() < 12 || &body[..8] != b"OpusHead" {
                return Err("Ogg recovery source is not Opus".to_string());
            }
            pre_skip = Some(u16::from_le_bytes([body[10], body[11]]) as u64);
        }
        let granule = u64::from_le_bytes(page[6..14].try_into().unwrap());
        if page_sequence >= 2 && granule > 0 {
            last_data_page = Some((offset, page, granule, header[5] & 0x04 != 0));
        }
        offset = offset.saturating_add(page_len as u64);
    }

    let Some((last_page_offset, mut last_page, granule, had_eos)) = last_data_page else {
        return Ok(None);
    };
    let pre_skip = pre_skip.ok_or_else(|| "Ogg recovery source is missing pre-skip".to_string())?;
    let valid_len = last_page_offset.saturating_add(last_page.len() as u64);
    let needs_repair = valid_len != original_len || !had_eos;
    // A checkpoint granule includes encoder lookahead that only later packets
    // can drain. When recovery promotes that checkpoint to EOS, its last
    // decodable sample is therefore one pre-skip earlier.
    let final_granule = if had_eos {
        granule
    } else {
        granule
            .checked_sub(pre_skip)
            .ok_or_else(|| "recovered Ogg granule precedes pre-skip".to_string())?
    };
    if needs_repair {
        file.set_len(valid_len)
            .map_err(|error| format!("truncate torn Ogg tail: {error}"))?;
        if !had_eos {
            last_page[5] |= 0x04;
            last_page[6..14].copy_from_slice(&final_granule.to_le_bytes());
            last_page[22..26].fill(0);
            let checksum = ogg_crc(&last_page);
            last_page[22..26].copy_from_slice(&checksum.to_le_bytes());
            file.seek(SeekFrom::Start(last_page_offset))
                .and_then(|_| file.write_all(&last_page))
                .map_err(|error| format!("commit recovered Ogg EOS page: {error}"))?;
        }
        file.sync_all()
            .map_err(|error| format!("sync recovered Ogg archive: {error}"))?;
    }
    Ok(Some(RecoveredArchive {
        media_samples_48k: final_granule.saturating_sub(pre_skip),
        size_bytes: valid_len,
        repaired: needs_repair,
    }))
}

fn ogg_crc(bytes: &[u8]) -> u32 {
    let mut crc = 0_u32;
    for byte in bytes {
        crc ^= (*byte as u32) << 24;
        for _ in 0..8 {
            crc = if crc & 0x8000_0000 != 0 {
                (crc << 1) ^ 0x04c1_1db7
            } else {
                crc << 1
            };
        }
    }
    crc
}

#[cfg(test)]
mod tests {
    use super::*;
    use ogg::PacketReader;
    use std::fs::File;
    use tempfile::tempdir;

    fn archive_timeline(path: &Path) -> (u64, u64, u64) {
        let mut reader = PacketReader::new(File::open(path).unwrap());
        let mut packets = Vec::new();
        while let Some(packet) = reader.read_packet().unwrap() {
            packets.push(packet);
        }
        let pre_skip = u16::from_le_bytes(packets[0].data[10..12].try_into().unwrap()) as u64;
        let decoded_samples = packets[2..]
            .iter()
            .map(|packet| {
                opus2::packet::get_nb_samples(&packet.data, ARCHIVE_SAMPLE_RATE).unwrap() as u64
            })
            .sum();
        let final_granule = packets.last().unwrap().absgp_page();
        (pre_skip, decoded_samples, final_granule)
    }

    #[test]
    fn writes_bounded_valid_ogg_opus_archive() {
        let root = tempdir().unwrap();
        let path = root.path().join("microphone.opus");
        let mut writer = OggOpusWriter::create(&path, 1).unwrap();
        let samples: Vec<f32> = (0..ARCHIVE_SAMPLE_RATE / 2)
            .map(|index| ((index as f32 / 80.0).sin()) * 0.1)
            .collect();
        writer.push_interleaved(&samples).unwrap();
        assert_eq!(writer.finish().unwrap(), samples.len() as u64);

        let file = File::open(&path).unwrap();
        let mut reader = PacketReader::new(file);
        let mut packets = Vec::new();
        while let Some(packet) = reader.read_packet().unwrap() {
            packets.push(packet);
        }
        assert!(packets.len() > 3);
        assert_eq!(&packets[0].data[..8], b"OpusHead");
        assert_eq!(&packets[1].data[..8], b"OpusTags");
        assert!(packets.last().unwrap().last_in_stream());
        assert!(path.metadata().unwrap().len() < 128 * 1024);
    }

    #[test]
    fn flushes_encoder_lookahead_across_the_tail_frame_boundary() {
        for channels in [1, 2] {
            for tail_frames in [648, 649, 832, 959] {
                let root = tempdir().unwrap();
                let path = root
                    .path()
                    .join(format!("tail-{channels}-{tail_frames}.opus"));
                let media_frames = OPUS_FRAME_SAMPLES * 2 + tail_frames;
                let mut writer = OggOpusWriter::create(&path, channels).unwrap();
                writer
                    .push_interleaved(&vec![0.02; media_frames * channels])
                    .unwrap();
                assert_eq!(writer.finish().unwrap(), media_frames as u64);

                let (pre_skip, decoded_samples, final_granule) = archive_timeline(&path);
                assert_eq!(final_granule - pre_skip, media_frames as u64);
                assert!(
                    final_granule <= decoded_samples,
                    "EOS granule {final_granule} exceeds {decoded_samples} decoded samples"
                );
            }
        }
    }

    #[test]
    fn recovery_truncates_torn_tail_and_marks_last_checkpoint_eos() {
        let root = tempdir().unwrap();
        let path = root.path().join("system.opus");
        let mut writer = OggOpusWriter::create(&path, 1).unwrap();
        writer
            .push_interleaved(&vec![0.02; ARCHIVE_SAMPLE_RATE as usize * 2 + 9_600])
            .unwrap();
        writer.finish().unwrap();
        let original = fs::read(&path).unwrap();
        let last_page = original
            .windows(4)
            .rposition(|window| window == b"OggS")
            .unwrap();
        assert!(last_page > 0);
        OpenOptions::new()
            .write(true)
            .open(&path)
            .unwrap()
            .set_len(last_page as u64 + 12)
            .unwrap();

        let recovered = recover_ogg_opus_archive(&path).unwrap().unwrap();
        assert!(recovered.repaired);
        assert!(recovered.size_bytes < original.len() as u64);
        let (pre_skip, decoded_samples, final_granule) = archive_timeline(&path);
        assert_eq!(final_granule, decoded_samples);
        assert_eq!(recovered.media_samples_48k, decoded_samples - pre_skip);
        let mut reader = PacketReader::new(File::open(&path).unwrap());
        let mut last = None;
        while let Some(packet) = reader.read_packet().unwrap() {
            last = Some(packet);
        }
        assert!(last.unwrap().last_in_stream());
    }
}
