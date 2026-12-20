import { compressPhoto } from './compress';
import jsQR from 'jsqr';
import { ApiError } from '../api';

export interface Scan {
  qrToken: string;
  imageBase64: string;
  imageMediaType: 'image/jpeg' | 'image/png';
  url: string;
  sourceBytes?: number;
  sentBytes?: number;
}
const maximum = 15 * 1024 * 1024;

export async function readScan(bytes: Blob, pixels = imagePixels, compress = true): Promise<Scan> {
  const imageMediaType = bytes.type;
  if (imageMediaType !== 'image/jpeg' && imageMediaType !== 'image/png' || !bytes.size || bytes.size > maximum)
    throw new ApiError(422, 'INVALID_IMAGE');
  async function decode(file: Blob) {
    const image = await pixels(file);
    return jsQR(image.data, image.width, image.height)?.data;
  }
  const qrToken = await decode(bytes);
  if (!qrToken) throw new ApiError(422, 'QR_UNREADABLE');
  const sent = compress ? await compressPhoto(bytes, qrToken, decode) : bytes;
  const url = await dataUrl(sent);
  return { qrToken, imageBase64: url.split(',')[1], imageMediaType: sent === bytes ? imageMediaType : 'image/jpeg',
    url, sourceBytes: bytes.size, sentBytes: sent.size };
}

export function dataUrl(bytes: Blob): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(String(reader.result));
    reader.onerror = () => reject(reader.error);
    reader.readAsDataURL(bytes);
  });
}

async function imagePixels(bytes: Blob): Promise<ImageData> {
  const bitmap = await createImageBitmap(bytes);
  try {
    if (bitmap.width * bitmap.height > 24_000_000) throw new ApiError(422, 'INVALID_IMAGE');
    const canvas = document.createElement('canvas');
    const scale = Math.min(1, 3000 / Math.max(bitmap.width, bitmap.height));
    canvas.width = Math.max(1, Math.round(bitmap.width * scale));
    canvas.height = Math.max(1, Math.round(bitmap.height * scale));
    const context = canvas.getContext('2d')!;
    context.drawImage(bitmap, 0, 0, canvas.width, canvas.height);
    return context.getImageData(0, 0, canvas.width, canvas.height);
  } finally { bitmap.close(); }
}

export function frame(video: HTMLVideoElement): Promise<Blob> {
  const canvas = document.createElement('canvas');
  canvas.width = video.videoWidth;
  canvas.height = video.videoHeight;
  if (!canvas.width || !canvas.height) return Promise.reject(new ApiError(422, 'CAMERA_NOT_READY'));
  canvas.getContext('2d')!.drawImage(video, 0, 0);
  return new Promise((resolve, reject) => canvas.toBlob(blob => blob ? resolve(blob) : reject(new Error('Frame failed')), 'image/jpeg', .92));
}
