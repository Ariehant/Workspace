import { describe, expect, it } from 'vitest';
import { driveFileOf, driveKind, driveOpenUrl, previewKindOf } from './index';

const ID = '1AbC_def-GHIjkl23';

describe('Drive files', () => {
  it("a block's attributes as a pointer; nothing without a real id", () => {
    expect(driveFileOf({ fileId: ID, name: 'Gripper BOM', mimeType: 'x', size: 4 })).toEqual({
      fileId: ID,
      name: 'Gripper BOM',
      mimeType: 'x',
      modifiedAt: null,
      size: 4,
    });
    for (const fileId of ['', 'short', '../../etc', 'a b c d e f g h', null]) {
      expect(driveFileOf({ fileId }), String(fileId)).toBeNull();
    }
  });

  it('opens by its id, whatever the page says', () => {
    expect(driveOpenUrl(ID)).toBe(`https://drive.google.com/open?id=${ID}`);
  });

  it('kinds for people', () => {
    expect(driveKind('application/vnd.google-apps.spreadsheet')).toBe('Google Sheets');
    expect(driveKind('application/pdf')).toBe('PDF');
    expect(driveKind('image/png')).toBe('Image');
    expect(driveKind('model/step')).toBe('File');
  });
});

describe('previews', () => {
  it('by name, then by type; SVGs and others have none', () => {
    expect(previewKindOf('Arm.PNG')).toBe('image');
    expect(previewKindOf('spec.pdf')).toBe('pdf');
    expect(previewKindOf('BOM.xlsx')).toBe('xlsx');
    expect(previewKindOf('Report.docx')).toBe('docx');
    expect(previewKindOf('scan', 'application/pdf')).toBe('pdf');
    expect(previewKindOf('photo', 'image/jpeg')).toBe('image');
    expect(previewKindOf('logo.svg', 'image/svg+xml')).toBeNull();
    expect(previewKindOf('model.step')).toBeNull();
    expect(previewKindOf('old.doc')).toBeNull();
  });
});
