use super::archive::ARCHIVE_SAMPLE_RATE;
use ogg::{PacketWriteEndInfo, PacketWriter};
use opus2::{Application, Bitrate, Channels, Encoder};
use std::fs::{File, OpenOptions};
use std::io::Write;
use std::path::Path;

const OPUS_MAX_PACKET_BYTES: usize = 4_000;
const PAGE_FRAME_COUNT: u64 = 50;
pub(super) struct OggOpusWriter {
    frame_samples: usize,
    granule_scale: u64,
    writer: PacketWriter<'static, File>,
    encoder: Encoder,
    serial: u32,
    channels: usize,
    pre_skip: u16,
    pending_pcm: Vec<f32>,
    frame_buffer: Vec<f32>,
    packet_buffer: Vec<u8>,
    media_samples: u64,
    encoded_frames: u64,
}

impl OggOpusWriter {
    pub(super) fn create(path: &Path, channels: usize) -> Result<Self, String> {
        let file = OpenOptions::new()
            .create_new(true)
            .write(true)
            .open(path)
            .map_err(|error| format!("create Ogg Opus archive: {error}"))?;
        Self::new(file, random_serial(path), channels, ARCHIVE_SAMPLE_RATE)
    }

    pub(super) fn new(file: File, serial: u32, channels: usize, rate: u32) -> Result<Self, String> {
        let frame_samples = rate as usize / 50;
        let granule_scale = u64::from(ARCHIVE_SAMPLE_RATE / rate);
        let opus_channels = match channels {
            1 => Channels::Mono,
            2 => Channels::Stereo,
            _ => return Err("Opus archive supports one or two channels".to_string()),
        };
        let mut encoder = Encoder::new(rate, opus_channels, Application::Audio)
            .map_err(|error| format!("create Opus encoder: {error}"))?;
        encoder
            .set_bitrate(Bitrate::Bits(if channels == 1 { 64_000 } else { 96_000 }))
            .map_err(|error| format!("configure Opus bitrate: {error}"))?;
        encoder
            .set_vbr(true)
            .map_err(|error| format!("configure Opus VBR: {error}"))?;
        let pre_skip = u16::try_from(
            encoder
                .get_lookahead()
                .map_err(|error| format!("read Opus lookahead: {error}"))?,
        )
        .map_err(|_| "invalid Opus lookahead".to_string())?;
        let mut writer = PacketWriter::new(file);
        writer
            .write_packet(
                opus_head(channels as u8, pre_skip * granule_scale as u16, rate),
                serial,
                PacketWriteEndInfo::EndPage,
                0,
            )
            .and_then(|()| writer.write_packet(opus_tags(), serial, PacketWriteEndInfo::EndPage, 0))
            .map_err(|error| format!("write Ogg Opus headers: {error}"))?;
        writer
            .inner_mut()
            .sync_data()
            .map_err(|error| format!("sync Ogg Opus headers: {error}"))?;
        Ok(Self {
            writer,
            encoder,
            serial,
            channels,
            pre_skip,
            frame_samples,
            granule_scale,
            pending_pcm: Vec::with_capacity(frame_samples * channels * 2),
            frame_buffer: vec![0.0; frame_samples * channels],
            packet_buffer: vec![0_u8; OPUS_MAX_PACKET_BYTES],
            media_samples: 0,
            encoded_frames: 0,
        })
    }

    pub(super) fn push_interleaved(&mut self, samples: &[f32]) -> Result<(), String> {
        self.pending_pcm.extend_from_slice(samples);
        let frame_len = self.frame_samples * self.channels;
        let mut consumed = 0_usize;
        while self.pending_pcm.len() - consumed >= frame_len {
            self.frame_buffer
                .copy_from_slice(&self.pending_pcm[consumed..consumed + frame_len]);
            let frame = std::mem::take(&mut self.frame_buffer);
            let end = if (self.encoded_frames + 1) % PAGE_FRAME_COUNT == 0 {
                PacketWriteEndInfo::EndPage
            } else {
                PacketWriteEndInfo::NormalPacket
            };
            self.encode_packet(&frame, self.frame_samples as u64, end)?;
            self.frame_buffer = frame;
            consumed += frame_len;
        }
        if consumed > 0 {
            self.pending_pcm.drain(..consumed);
        }
        Ok(())
    }

    fn encode_packet(
        &mut self,
        pcm: &[f32],
        media_samples: u64,
        end: PacketWriteEndInfo,
    ) -> Result<(), String> {
        let packet_len = self
            .encoder
            .encode_float(pcm, &mut self.packet_buffer)
            .map_err(|error| format!("encode Opus packet: {error}"))?;
        self.media_samples = self.media_samples.saturating_add(media_samples);
        self.encoded_frames = self.encoded_frames.saturating_add(1);
        let granule = (self.pre_skip as u64 + self.media_samples) * self.granule_scale;
        self.writer
            .write_packet(
                self.packet_buffer[..packet_len].to_vec(),
                self.serial,
                end,
                granule,
            )
            .map_err(|error| format!("mux Opus packet: {error}"))?;
        if end != PacketWriteEndInfo::NormalPacket {
            self.writer
                .inner_mut()
                .flush()
                .and_then(|()| self.writer.inner_mut().sync_data())
                .map_err(|error| format!("checkpoint Ogg Opus archive: {error}"))?;
        }
        Ok(())
    }

    pub(super) fn finish(mut self) -> Result<u64, String> {
        let frame_len = self.frame_samples * self.channels;
        let remaining_frames = self.pending_pcm.len() / self.channels;
        // The EOS granule includes pre-skip, so the encoded packet timeline
        // must cover both the source tail and that encoder lookahead.
        let tail_packets = (self.pre_skip as usize + remaining_frames).div_ceil(self.frame_samples);
        for packet_index in 0..tail_packets {
            self.frame_buffer.fill(0.0);
            let media_samples = if packet_index == 0 {
                let remaining_samples = self.pending_pcm.len().min(frame_len);
                self.frame_buffer[..remaining_samples]
                    .copy_from_slice(&self.pending_pcm[..remaining_samples]);
                self.pending_pcm.clear();
                remaining_frames as u64
            } else {
                0
            };
            let end = if packet_index + 1 == tail_packets {
                PacketWriteEndInfo::EndStream
            } else {
                PacketWriteEndInfo::NormalPacket
            };
            let frame = std::mem::take(&mut self.frame_buffer);
            self.encode_packet(&frame, media_samples, end)?;
            self.frame_buffer = frame;
        }
        let mut file = self.writer.into_inner();
        file.flush()
            .and_then(|()| file.sync_all())
            .map_err(|error| format!("finalize Ogg Opus archive: {error}"))?;
        Ok(self.media_samples)
    }
}

fn opus_head(channels: u8, pre_skip: u16, rate: u32) -> Vec<u8> {
    let mut packet = Vec::with_capacity(19);
    packet.extend_from_slice(b"OpusHead");
    packet.push(1);
    packet.push(channels);
    packet.extend_from_slice(&pre_skip.to_le_bytes());
    packet.extend_from_slice(&rate.to_le_bytes());
    packet.extend_from_slice(&0_i16.to_le_bytes());
    packet.push(0);
    packet
}

fn opus_tags() -> Vec<u8> {
    const VENDOR: &[u8] = b"MyAgents bundled libopus (libopus_sys 0.3.3)";
    let mut packet = Vec::with_capacity(16 + VENDOR.len());
    packet.extend_from_slice(b"OpusTags");
    packet.extend_from_slice(&(VENDOR.len() as u32).to_le_bytes());
    packet.extend_from_slice(VENDOR);
    packet.extend_from_slice(&0_u32.to_le_bytes());
    packet
}

fn random_serial(path: &Path) -> u32 {
    use sha2::{Digest, Sha256};
    let mut hasher = Sha256::new();
    hasher.update(path.as_os_str().as_encoded_bytes());
    hasher.update(uuid::Uuid::new_v4().as_bytes());
    let digest = hasher.finalize();
    u32::from_le_bytes([digest[0], digest[1], digest[2], digest[3]])
}
