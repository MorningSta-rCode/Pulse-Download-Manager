import type { LmsAuthProfile } from '../../shared/types.js'
import { createClassinoProfile } from './classino.js'
import type { LmsProfile } from './types.js'

/** Shared main-process profile instances keep in-memory login tokens coherent. */
const classino = createClassinoProfile()

export const LMS_PROFILES: LmsProfile[] = [classino]

export function lmsProfiles(): LmsProfile[] {
  return LMS_PROFILES
}

export function lmsAuthProfiles(): LmsAuthProfile[] {
  return LMS_PROFILES.map((profile) => ({
    id: profile.id,
    name: profile.name,
    origins: [...profile.origins],
    fixedOrigin: profile.fixedOrigin,
    fields: profile.fields.map((field) => ({ ...field }))
  }))
}

export function findLmsProfile(id: string | undefined): LmsProfile | undefined {
  if (!id) return undefined
  return LMS_PROFILES.find((profile) => profile.id === id)
}

export function findLmsProfileForUrl(
  raw: string
): { profile: LmsProfile; match: NonNullable<ReturnType<LmsProfile['match']>> } | null {
  for (const profile of LMS_PROFILES) {
    const match = profile.match(raw)
    if (match) return { profile, match }
  }
  return null
}
