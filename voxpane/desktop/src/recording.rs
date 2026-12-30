use anyhow::{ensure, Result};
use ogg::{
    PacketWriteEndInfo::{EndPage, EndStream, NormalPacket},
    PacketWriter,
};
use opus::{Application, Bitrate, Channels, Encoder};
use serde::{Deserialize, Serialize};

#[derive(Clone, Copy, Default, Deserialize, Serialize)]
#[serde(rename_all = "lowercase")]
pub enum Quality {
    Low,
    #[default]
    Medium,
    // For music and other sounds. Speech hardly gains anything above medium.
    High,
}

impl Quality {
    fn bitrate(self) -> i32 {
        match self {
            Self::Low => 16_000,
            Self::Medium => 32_000,
            Self::High => 48_000,
        }
    }
}

pub const OPUS_RATES: [u32; 5] = [48000, 24000, 16000, 12000, 8000];

pub fn check_rate(rate: u32) -> Result<()> {
    ensure!(
        OPUS_RATES.contains(&rate),
        "Unsupported microphone rate ({rate} Hz). Select 48, 24, 16, 12 or 8 kHz for Opus."
    );
    Ok(())
}

// Require 200 ms and three complete 20 ms frames above -45 dBFS RMS.
// Keep the entire take, including pauses.
pub fn encode(samples: &[i16], rate: u32, quality: Quality) -> Result<Option<Vec<u8>>> {
    check_rate(rate)?;
    let frame = rate as usize / 50;
    let threshold = 10f64.powf(-4.5) * 32768. * 32768. * frame as f64;
    if samples.len() * 5 < rate as usize
        || samples
            .chunks_exact(frame)
            .filter(|chunk| {
                chunk.iter().map(|&v| i64::from(v).pow(2)).sum::<i64>() as f64 > threshold
            })
            .nth(2)
            .is_none()
    {
        return Ok(None);
    }
    ogg_opus(samples, rate, quality).map(Some)
}

fn ogg_opus(samples: &[i16], rate: u32, quality: Quality) -> Result<Vec<u8>> {
    let mut encoder = Encoder::new(rate, Channels::Mono, Application::Audio)?;
    encoder.set_bitrate(Bitrate::Bits(quality.bitrate()))?;
    encoder.set_vbr(true)?;
    encoder.set_vbr_constraint(false)?;

    // RFC 7845: pre-skip and granule positions always use a 48 kHz clock.
    let scale = 48000 / rate;
    let delay = encoder.get_lookahead()? as usize;
    let skip = (delay * scale as usize) as u16;
    let mut header = b"OpusHead\x01\x01".to_vec();
    header.extend(skip.to_le_bytes());
    header.extend(rate.to_le_bytes());
    header.extend([0, 0, 0]); // zero gain, channel mapping family 0
    let mut writer = PacketWriter::new(Vec::new());
    let serial = uuid::Uuid::new_v4().as_u128() as u32;
    writer.write_packet(header, serial, EndPage, 0)?;
    writer.write_packet(
        b"OpusTags\x07\0\0\0Voxpane\0\0\0\0".to_vec(),
        serial,
        EndPage,
        0,
    )?;

    // Flush the encoder delay even when the last input frame was full. Trim
    // padding via the final granule position, so neither end loses samples.
    let frame = rate as usize / 50;
    let end = samples.len() + delay;
    let mut padded = vec![0; frame];
    for start in (0..end).step_by(frame) {
        let chunk = match samples.get(start..start + frame) {
            Some(full) => full,
            None => {
                padded.fill(0);
                if let Some(tail) = samples.get(start..) {
                    padded[..tail.len()].copy_from_slice(tail);
                }
                &padded
            }
        };
        let packet = encoder.encode_vec(chunk, 1275)?;
        let next = start + frame;
        let boundary = if next >= end {
            EndStream
        } else if next.is_multiple_of(rate as usize) {
            EndPage
        } else {
            NormalPacket
        };
        writer.write_packet(
            packet,
            serial,
            boundary,
            next.min(end) as u64 * u64::from(scale),
        )?;
    }
    Ok(writer.into_inner())
}
