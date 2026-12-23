declare module 'opusscript' {
  export const Application: {
    readonly VOIP: number;
    readonly AUDIO: number;
    readonly RESTRICTED_LOWDELAY: number;
  };

  export default class OpusScript {
    static readonly Application: {
      readonly VOIP: number;
      readonly AUDIO: number;
      readonly RESTRICTED_LOWDELAY: number;
    };

    constructor(samplingRate: number, channels: number, application?: number);
    encode(buffer: Buffer, frameSize: number): Buffer;
    decode(buffer: Buffer): Buffer;
    delete(): void;
  }
}
