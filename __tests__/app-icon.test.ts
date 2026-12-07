import fs from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";

const ROOT = path.resolve(__dirname, "..");
const PUBLIC = path.join(ROOT, "public");
const PNG_MAGIC = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];

function readPng(name: string): Buffer {
  return fs.readFileSync(path.join(PUBLIC, name));
}

function expectPng(name: string, width: number, height: number) {
  const buf = readPng(name);
  expect(Array.from(buf.subarray(0, 8)), `${name} must start with the PNG signature`).toEqual(
    PNG_MAGIC
  );
  // IHDR is the first chunk: 8-byte signature, 4-byte length, 4-byte type.
  expect(buf.subarray(12, 16).toString("latin1"), `${name} must have an IHDR chunk`).toBe("IHDR");
  // Same magic bytes as the array check above, kept because the icon contract
  // names this exact assertion (redundancy is the point of the gate here).
  expect(buf.subarray(1, 4).toString()).toBe("PNG");
  expect(buf.readUInt32BE(16), `${name} width`).toBe(width);
  expect(buf.readUInt32BE(20), `${name} height`).toBe(height);
}

describe("app icon set", () => {
  it("ships a 192x192 home-screen icon", () => {
    expectPng("icon-192.png", 192, 192);
  });

  it("ships a 512x512 home-screen icon", () => {
    expectPng("icon-512.png", 512, 512);
  });

  it("ships a 180x180 apple-touch icon", () => {
    expectPng("apple-touch-icon.png", 180, 180);
  });

  it("keeps the SVG free of text and external references", () => {
    const svg = fs.readFileSync(path.join(PUBLIC, "app-icon.svg"), "utf8");
    expect(svg).not.toContain("<text");
    expect(svg).not.toContain("<image");
  });

  it("declares the whole icon set in the layout metadata", () => {
    const layout = fs.readFileSync(path.join(ROOT, "app/layout.tsx"), "utf8");
    const start = layout.indexOf("icons:");
    expect(start, "app/layout.tsx must declare an icons block").toBeGreaterThan(-1);
    const end = layout.indexOf("openGraph:", start);
    expect(end, "the icons block must be followed by openGraph in the metadata").toBeGreaterThan(
      start
    );
    const iconsBlock = layout.slice(start, end);

    expect(iconsBlock).toContain("/app-icon.svg");
    expect(iconsBlock).toContain("/icon-192.png");
    expect(iconsBlock).toContain("/icon-512.png");
    expect(iconsBlock).toContain("/apple-touch-icon.png");
  });
});
