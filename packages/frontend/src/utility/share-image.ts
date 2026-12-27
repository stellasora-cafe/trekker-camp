/*
 * SPDX-FileCopyrightText: trekker-camp contributors
 * SPDX-License-Identifier: AGPL-3.0-only
 */

function encode(canvas: HTMLCanvasElement, type: 'image/jpeg' | 'image/png', quality?: number): Promise<Blob> {
	return new Promise((resolve, reject) => {
		canvas.toBlob(blob => {
			if (blob?.type === type) resolve(blob);
			else reject(new Error('Image encoding unavailable'));
		}, type, quality);
	});
}

export function encodeShareImage(canvas: HTMLCanvasElement): Promise<Blob> {
	return encode(canvas, 'image/jpeg', .95);
}

// Copy the verified preview at its original dimensions without rendering the post again.
export async function clipboardImage(image: Blob): Promise<Blob> {
	const bitmap = await createImageBitmap(image);
	try {
		const canvas = window.document.createElement('canvas');
		canvas.width = bitmap.width;
		canvas.height = bitmap.height;
		const ctx = canvas.getContext('2d');
		if (!ctx) throw new Error('Canvas unavailable');
		ctx.drawImage(bitmap, 0, 0);
		return encode(canvas, 'image/png');
	} finally {
		bitmap.close();
	}
}
