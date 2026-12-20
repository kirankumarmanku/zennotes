import { describe, expect, it } from 'vitest'
import { googleDriveDefaultVault, googleDriveJoinName, googleDriveOtherVaultsText } from './GoogleDriveSyncSettings'

const vault = (id: string, name: string) => ({ id, name, createdAt: null })

describe('Google Drive sync settings', () => {
  it('offers the vault named like this one first, or the only one', () => {
    const both = [vault('personal-zen', 'Personal-Zen'), vault('personal-2', 'personal 2')]
    expect(googleDriveDefaultVault(both, 'Personal Zen')).toBe('personal-zen')
    expect(googleDriveDefaultVault(both, 'Work')).toBeNull()
    expect(googleDriveDefaultVault([vault('personal-2', 'personal 2')], 'Work')).toBe('personal-2')
  })

  it('joins with a name that leads to the same vault', () => {
    expect(googleDriveJoinName(vault('personal-2', 'personal 2'))).toBe('personal 2')
    expect(googleDriveJoinName(vault('notes', 'Renamed later'))).toBe('notes')
  })

  it('warns only when the folder holds other vaults', () => {
    expect(googleDriveOtherVaultsText([], 'Mac')).toBeNull()
    expect(googleDriveOtherVaultsText(['Personal-Zen'], 'Mac')).toMatch(/also holds another vault, “Personal-Zen”/)
    expect(googleDriveOtherVaultsText(['A', 'B', 'C'], 'iPhone')).toMatch(/“A”, “B” and “C”/)
  })
})
