import sharp from 'sharp';
import { config } from '../config/env.js';

export async function toJpeg(buffer) {
  return sharp(buffer)
    .jpeg({ quality: config.image.jpegQuality })
    .toBuffer();
}
