// 휴대폰 사진(3~5MB)을 긴 변 1600px JPEG로 줄여 data URL로 돌려준다.
// 저장(receipt_image_url)과 영수증 인식에 같은 사진을 쓴다. 줄이면 글자는 충분히 읽히고 용량은 수백 KB가 된다.

const MAX_SIDE = 1600
const QUALITY = 0.8

/** 줄이지 못하면(브라우저가 이 형식을 못 그리는 경우 등) null */
export async function compressImage(file: File): Promise<string | null> {
  try {
    const bitmap = await createImageBitmap(file, { imageOrientation: 'from-image' })
    const scale = Math.min(1, MAX_SIDE / Math.max(bitmap.width, bitmap.height))
    const canvas = document.createElement('canvas')
    canvas.width = Math.round(bitmap.width * scale)
    canvas.height = Math.round(bitmap.height * scale)
    const ctx = canvas.getContext('2d')
    if (!ctx) return null
    ctx.drawImage(bitmap, 0, 0, canvas.width, canvas.height)
    bitmap.close()
    return canvas.toDataURL('image/jpeg', QUALITY)
  } catch {
    return null
  }
}

/** data URL의 실제 바이트 수 (base64 길이로 계산) */
export function dataUrlBytes(dataUrl: string): number {
  const base64 = dataUrl.slice(dataUrl.indexOf(',') + 1)
  return Math.floor((base64.length * 3) / 4)
}
