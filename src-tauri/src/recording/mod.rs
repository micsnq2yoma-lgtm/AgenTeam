//! App-global recording authority.

pub(crate) mod analysis;
mod archive;
mod audio_samples;
mod opus_writer;
mod record_opus;
#[cfg(test)]
pub(crate) use record_opus::tests::write_signal_fixture;
mod upload;
pub(crate) use upload::{prepare_record_upload, PreparedRecordUpload};
pub(crate) mod audio;
mod capture;
mod lifecycle;
pub(crate) mod manager;
pub(crate) mod privacy_settings;
mod timing;

pub use capture::{CaptureFormat, CaptureSelection, PreparedSource};
pub use manager::{ManagedRecordingManager, RecordingChange, RecordingManager, RecordingSnapshot};
