import { AppError } from './types';

interface ImageContainer {
  width?: number;
  height?: number;
  xPosition?: number;
  yPosition?: number;
  containerName?: string;
}

// SDK 0.0.16's ImageContainerProperty declares 20–288 × 20–144px.
// Its page validator and the simulator do not enforce these firmware limits.
export function validateImageContainers(images: readonly ImageContainer[]): void {
  if (images.length > 4) throw new AppError('image', '画像枠は最大4個です。');
  for (const image of images) {
    const { width, height, xPosition: x = 0, yPosition: y = 0 } = image;
    if (typeof width !== 'number' || typeof height !== 'number'
      || !Number.isInteger(width) || !Number.isInteger(height) || width < 20 || width > 288 || height < 20 || height > 144
      || !Number.isInteger(x) || !Number.isInteger(y) || x < 0 || y < 0 || x + width > 576 || y + height > 288) {
      throw new AppError('image', `画像枠「${image.containerName ?? '不明'}」の寸法がG2の仕様外です（${width}×${height}）。`);
    }
  }
}
