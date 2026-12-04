import { describe, expect, it } from 'vitest';

import { movedWorkspaceFilesPath } from './workspaceFilesDir';

describe('movedWorkspaceFilesPath', () => {
  it('maps a path through the pre-rename folder onto agenteam_files', () => {
    expect(movedWorkspaceFilesPath('/Users/a/proj/myagents_files/generated_images/x.png'))
      .toBe('/Users/a/proj/agenteam_files/generated_images/x.png');
    expect(movedWorkspaceFilesPath('C:\\proj\\myagents_files\\temp\\y.wav'))
      .toBe('C:\\proj\\agenteam_files\\temp\\y.wav');
    expect(movedWorkspaceFilesPath('myagents_files/a.txt')).toBe('agenteam_files/a.txt');
  });

  it('only rewrites the folder segment closest to the file', () => {
    expect(movedWorkspaceFilesPath('/x/myagents_files/proj/myagents_files/a'))
      .toBe('/x/myagents_files/proj/agenteam_files/a');
  });

  it('leaves other paths alone', () => {
    expect(movedWorkspaceFilesPath('/proj/agenteam_files/a')).toBeUndefined();
    expect(movedWorkspaceFilesPath('/proj/my_myagents_files/a')).toBeUndefined();
  });
});
