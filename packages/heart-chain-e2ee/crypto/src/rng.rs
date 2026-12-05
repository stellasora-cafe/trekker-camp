/*
 * SPDX-FileCopyrightText: syuilo and misskey-project
 * SPDX-License-Identifier: AGPL-3.0-only
 */

//! OS randomness. The infallible wrapper exists because ML-KEM key generation
//! asks for `rand_core::CryptoRng`, while `getrandom` itself is fallible.

use core::convert::Infallible;

use rand_core::{TryCryptoRng, TryRng};

pub struct SysRng;

impl TryRng for SysRng {
    type Error = Infallible;

    fn try_next_u32(&mut self) -> Result<u32, Self::Error> {
        let mut bytes = [0u8; 4];
        self.try_fill_bytes(&mut bytes)?;
        Ok(u32::from_le_bytes(bytes))
    }

    fn try_next_u64(&mut self) -> Result<u64, Self::Error> {
        let mut bytes = [0u8; 8];
        self.try_fill_bytes(&mut bytes)?;
        Ok(u64::from_le_bytes(bytes))
    }

    fn try_fill_bytes(&mut self, dst: &mut [u8]) -> Result<(), Self::Error> {
        // A failed OS RNG must not silently continue with a weak stream.
        getrandom::fill(dst).expect("operating system random number generator");
        Ok(())
    }
}

impl TryCryptoRng for SysRng {}
