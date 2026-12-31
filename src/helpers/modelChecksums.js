// sha256 of the fixed-address files both the build scripts and the app download.
// Bump together with the URL.
module.exports = {
  // model.onnx inside sherpa-onnx-pyannote-segmentation-3-0.tar.bz2 (upstream publishes no archive digest)
  SEGMENTATION_MODEL_SHA256: "220ad67ca923bef2fa91f2390c786097bf305bceb5e261d4af67b38e938e1079",
  EMBEDDING_MODEL_SHA256: "98daf9bcf1c8abf3db374fec4c27a5eda7c58705bb3f180d057b085a72a88bb5",
  SILERO_VAD_MODEL_SHA256: "9e2449e1087496d8d4caba907f23e0bd3f78d91fa552479bb9c23ac09cbb1fd6",
  WHISPER_VAD_MODEL_SHA256: "29940d98d42b91fbd05ce489f3ecf7c72f0a42f027e4875919a28fb4c04ea2cf",
};
