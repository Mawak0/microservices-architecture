// Decode and verify the actual JPEG, since resampling can change small QR modules.
export async function compressPhoto(source: Blob, token: string,
  decode: (candidate: Blob) => Promise<string | undefined>): Promise<Blob> {
  if (source.size <= 150 * 1024) return source;
  try {
    const bitmap = await createImageBitmap(source);
    const canvas = document.createElement('canvas');
    try {
      const ctx = canvas.getContext('2d');
      if (!ctx) return source;
      for (const [edge, quality] of [[1800, .82], [2400, .92]]) {
        const scale = Math.min(1, edge / Math.max(bitmap.width, bitmap.height));
        canvas.width = Math.max(1, Math.round(bitmap.width * scale));
        canvas.height = Math.max(1, Math.round(bitmap.height * scale));
        ctx.fillStyle = '#fff';
        ctx.fillRect(0, 0, canvas.width, canvas.height);
        ctx.imageSmoothingQuality = 'high';
        ctx.drawImage(bitmap, 0, 0, canvas.width, canvas.height);
        const jpeg = await new Promise<Blob | null>(resolve => canvas.toBlob(resolve, 'image/jpeg', quality));
        if (!jpeg || jpeg.type !== 'image/jpeg' || !jpeg.size || jpeg.size >= source.size) break;
        if (await decode(jpeg) === token) return jpeg;
      }
    } finally {
      canvas.width = canvas.height = 0;
      bitmap.close();
    }
  } catch { /* The original has already passed QR validation. */ }
  return source;
}
