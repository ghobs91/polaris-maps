import * as FileSystem from 'expo-file-system/legacy';
import { manipulateAsync } from 'expo-image-manipulator';
import { digestStringAsync, CryptoDigestAlgorithm } from 'expo-crypto';

/**
 * Street-imagery post-processing.
 *
 * There is NO on-device face or plate blurring here. Implementing it needs an
 * on-device ML detector (e.g. TFLite face detection + a plate detector) that
 * returns bounding boxes, and nothing in this module does that. `blurImage`
 * only re-encodes the photo, so it reports `blurred: false` and callers must
 * refuse to publish unblurred imagery. The Mapillary capture path does not use
 * this function at all: Mapillary blurs faces and plates on its servers.
 */

export interface BlurResult {
  outputUri: string;
  facesDetected: number;
  platesDetected: number;
  blurred: boolean;
}

/**
 * Re-encodes an image. It does not blur anything and always reports
 * `blurred: false`, because claiming otherwise is what lets unblurred photos of
 * bystanders reach a public feed.
 */
export async function blurImage(inputUri: string): Promise<BlurResult> {
  // No transform: without a detector there is no region to blur.

  const result = await manipulateAsync(
    inputUri,
    [], // No transforms for placeholder
    { compress: 0.85, format: 'jpeg' as const },
  );

  return {
    outputUri: result.uri,
    facesDetected: 0,
    platesDetected: 0,
    blurred: false,
  };
}

export async function computeImageHash(uri: string): Promise<string> {
  const base64 = await FileSystem.readAsStringAsync(uri, {
    encoding: 'base64',
  });

  return digestStringAsync(CryptoDigestAlgorithm.SHA256, base64);
}
