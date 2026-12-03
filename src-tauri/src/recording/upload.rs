use super::{opus_writer::OggOpusWriter, record_opus::RecordOpusMixer};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};
use tempfile::{Builder, NamedTempFile};

pub(crate) enum PreparedRecordUpload {
    Original(PathBuf),
    Mixed(NamedTempFile),
}

impl PreparedRecordUpload {
    pub(crate) fn path(&self) -> &Path {
        match self {
            Self::Original(path) => path,
            Self::Mixed(file) => file.path(),
        }
    }
}

/// Called on the recording owner's blocking worker. Keep the returned file
/// alive through upload so every error or cancellation removes the private mix.
pub(crate) fn prepare_record_upload(
    paths: &[&Path],
    scratch: &Path,
    intent: uuid::Uuid,
    cancelled: &AtomicBool,
) -> Result<PreparedRecordUpload, &'static str> {
    let check_cancel = || {
        if cancelled.load(Ordering::Acquire) {
            Err("record upload cancelled")
        } else {
            Ok(())
        }
    };
    check_cancel()?;
    let mut mixer = RecordOpusMixer::open(paths).map_err(|_| "invalid record archive")?;
    let mut output = if paths.len() == 2 {
        let tmp = Builder::new()
            .suffix(".ogg")
            .tempfile_in(scratch)
            .map_err(|_| "record mix unavailable")?;
        let writer = OggOpusWriter::new(
            tmp.reopen().map_err(|_| "record mix unavailable")?,
            intent.as_fields().0,
            1,
            16_000,
        )
        .map_err(|_| "record mix unavailable")?;
        Some((tmp, writer))
    } else {
        None
    };
    loop {
        check_cancel()?;
        let Some(chunk) = mixer.read_chunk().map_err(|_| "invalid record archive")? else {
            break;
        };
        if let Some((_, writer)) = &mut output {
            writer
                .push_interleaved(chunk.samples())
                .map_err(|_| "record mix unavailable")?;
        }
    }
    let summary = mixer.summary().ok_or("invalid record archive")?;
    check_cancel()?;
    if let Some((file, writer)) = output {
        if writer.finish().map_err(|_| "record mix unavailable")? != summary.output_samples_16k {
            return Err("invalid record mix duration");
        }
        Ok(PreparedRecordUpload::Mixed(file))
    } else {
        Ok(PreparedRecordUpload::Original(paths[0].to_owned()))
    }
}

#[cfg(test)]
mod tests {
    use super::super::record_opus::tests::write_signal_fixture;
    use super::*;
    use std::fs::File;

    #[test]
    fn preserves_original_and_streams_a_decodable_timeline_for_two_tracks() {
        let dir = tempfile::tempdir().unwrap();
        let a = dir.path().join("a.ogg");
        let b = dir.path().join("b.ogg");
        let expected = write_signal_fixture(&a, 1, 17, 0.2, 0.015);
        write_signal_fixture(&b, 2, 8, 0.2, 0.03);
        let cancelled = AtomicBool::new(false);
        let intent = uuid::Uuid::new_v4();
        let single = prepare_record_upload(&[&a], dir.path(), intent, &cancelled).unwrap();
        assert_eq!(single.path(), a);
        let mix = prepare_record_upload(&[&a, &b], dir.path(), intent, &cancelled).unwrap();
        let path = mix.path().to_owned();
        let mut reader = ogg::PacketReader::new(File::open(&path).unwrap());
        let head = reader.read_packet_expected().unwrap().data;
        assert_eq!(head[9], 1);
        assert_eq!(u32::from_le_bytes(head[12..16].try_into().unwrap()), 16_000);
        let pre_skip = u16::from_le_bytes(head[10..12].try_into().unwrap());
        reader.read_packet_expected().unwrap();
        let mut decoder = opus2::Decoder::new(16_000, opus2::Channels::Mono).unwrap();
        let mut samples = [0.0; 320];
        let mut decoded = 0;
        let mut end = None;
        let mut has_signal = false;
        while let Some(packet) = reader.read_packet().unwrap() {
            let count = decoder
                .decode_float(&packet.data, &mut samples, false)
                .unwrap();
            decoded += count;
            has_signal |= samples[..count].iter().any(|s| s.abs() > 0.01);
            if packet.last_in_stream() {
                end = Some(packet.absgp_page());
            }
        }
        assert_eq!(end.unwrap() - u64::from(pre_skip), expected);
        assert!(has_signal);
        assert!((decoded as u64 * 3).abs_diff(expected) <= 960);
        let retry = prepare_record_upload(&[&a, &b], dir.path(), intent, &cancelled).unwrap();
        assert!(std::fs::read(retry.path()).unwrap() == std::fs::read(mix.path()).unwrap());
        drop(retry);
        drop(reader);
        drop(mix);
        assert!(!path.exists());
        let bad = dir.path().join("bad");
        std::fs::write(&bad, [0; 32]).unwrap();
        assert!(prepare_record_upload(&[&a, &bad], dir.path(), intent, &cancelled).is_err());
        assert_eq!(std::fs::read_dir(dir.path()).unwrap().count(), 3);
    }
}
