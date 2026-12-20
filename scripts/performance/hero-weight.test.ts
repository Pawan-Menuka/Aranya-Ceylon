// Pre-production audit #62: one scroll through the homepage hero downloaded
// ~23 MB (desktop) / ~21 MB (phone). The owner chose lighter frames with the
// same 192-frame motion; this keeps a future re-export inside that budget.
import fs from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";

const HERO = path.resolve("aranya-next/public/hero");
function webpSize(file: string): { width: number; height: number } {
  const b = fs.readFileSync(file);
  if (b.toString("ascii", 0, 4) !== "RIFF" || b.toString("ascii", 8, 12) !== "WEBP") throw new Error(`${file} is not WebP`);
  const chunk = b.toString("ascii", 12, 16);
  if (chunk === "VP8 ") return { width: b.readUInt16LE(26) & 0x3fff, height: b.readUInt16LE(28) & 0x3fff };
  if (chunk === "VP8L") { const bits = b.readUInt32LE(21); return { width: (bits & 0x3fff) + 1, height: ((bits >> 14) & 0x3fff) + 1 }; }
  if (chunk === "VP8X") return { width: b.readUIntLE(24, 3) + 1, height: b.readUIntLE(27, 3) + 1 };
  throw new Error(`${file}: unknown WebP chunk ${chunk}`);
}

describe.each([
  { variant: "desktop", width: 1600, height: 900, budgetMb: 30 },
  { variant: "mobile", width: 960, height: 540, budgetMb: 15 },
])("hero $variant frames (audit #62)", ({ variant, width, height, budgetMb }) => {
  const dir = path.join(HERO, variant);
  const frames = fs.readdirSync(dir).filter(name => /^frame_\d{4}\.webp$/.test(name)).sort();
  it("keeps all 192 frames so the motion is unchanged", () => {
    expect(frames).toHaveLength(192);
    expect(frames[0]).toBe("frame_0001.webp");
    expect(frames.at(-1)).toBe("frame_0192.webp");
  });
  it(`serves ${width}×${height} frames within a ${budgetMb} MB scroll`, () => {
    const bytes = frames.reduce((sum, name) => sum + fs.statSync(path.join(dir, name)).size, 0);
    expect(bytes / 1e6).toBeLessThan(budgetMb);
    for (const name of [frames[0]!, frames[95]!, frames.at(-1)!]) expect(webpSize(path.join(dir, name))).toEqual({ width, height });
  });
});
