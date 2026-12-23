declare module 'jpeg-js' {
  export interface JpegDecodeOptions {
    colorTransform?: boolean;
    useTArray?: boolean;
    formatAsRGBA?: boolean;
    tolerantDecoding?: boolean;
    maxResolutionInMP?: number;
    maxMemoryUsageInMB?: number;
  }

  export interface RawImageData<T extends Uint8Array | Buffer = Uint8Array> {
    width: number;
    height: number;
    data: T;
  }

  export function decode(
    jpegData: Uint8Array | Buffer,
    opts?: JpegDecodeOptions & { useTArray: true },
  ): RawImageData<Uint8Array>;
  export function decode(
    jpegData: Uint8Array | Buffer,
    opts?: JpegDecodeOptions,
  ): RawImageData<Uint8Array | Buffer>;

  export function encode(
    imgData: { width: number; height: number; data: Uint8Array | Buffer },
    quality?: number,
  ): RawImageData<Buffer>;

  const jpegJs: {
    decode: typeof decode;
    encode: typeof encode;
  };
  export default jpegJs;
}
