import fs from 'fs';
import path from 'path';

const userReadToolsPath = path.resolve(
  __dirname,
  '../../src/modules/booking/assistant/userReadTools.ts',
);

describe('Nex AI personal data tools strict read-only invariant', () => {
  const source = fs.readFileSync(userReadToolsPath, 'utf8');

  it('contains zero Prisma write or transaction calls', () => {
    const forbiddenWrites = [
      /\.create\b/,
      /\.createMany\b/,
      /\.update\b/,
      /\.updateMany\b/,
      /\.upsert\b/,
      /\.delete\b/,
      /\.deleteMany\b/,
      /\$executeRaw\b/,
      /\$executeRawUnsafe\b/,
      /\$transaction\b/,
    ];
    for (const pattern of forbiddenWrites) {
      expect(source).not.toMatch(pattern);
    }
  });

  it('does not import mutation services', () => {
    const imports = [...source.matchAll(/from\s+['"]([^'"]+)['"]/g)].map((m) => m[1]);
    for (const target of imports) {
      expect(target).not.toMatch(/(?:reservation|payment|refund|counter|bookingDomain)/i);
    }
  });

  it('never selects sensitive PII, credential, or bank fields', () => {
    // Strip single-line and block comments so comment mentions do not false-positive.
    const code = source
      .replace(/\/\*[\s\S]*?\*\//g, '')
      .replace(/\/\/[^\n]*/g, '');
    const forbiddenFields = [
      'MatKhau',
      'Email',
      'SoDienThoai',
      'HoTen',
      'SoTaiKhoan',
      'TenNganHang',
      'TenChuTaiKhoan',
      'QRPayload',
      'RefreshToken',
      'PasswordResetOtp',
    ];
    for (const field of forbiddenFields) {
      expect(code).not.toContain(field);
    }
  });
});
