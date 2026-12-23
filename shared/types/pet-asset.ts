export type PetAssetError = 'cancelled' | 'busy' | 'too_large' | 'invalid_image' | 'failed'

export type PetAssetResult<T = true> = { ok: true; value: T } | { ok: false; error: PetAssetError }
