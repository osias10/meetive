export interface LocalModelArtifact {
  readonly id: string;
  readonly name: string;
  readonly tier: "light" | "balanced" | "quality";
  readonly description: string;
  readonly hardware_hint: string;
  readonly filename: string;
  readonly repository: string;
  readonly revision: string;
  readonly bytes: number;
  readonly sha256: string;
  readonly url: string;
  readonly license: string;
}

const MODEL_REVISION = "5359861c739e955e79d9a303bcbc70fb988958b1";
const artifact = (
  details: Omit<
    LocalModelArtifact,
    "repository" | "revision" | "url" | "license"
  >,
): LocalModelArtifact =>
  Object.freeze({
    ...details,
    repository: "ggerganov/whisper.cpp",
    revision: MODEL_REVISION,
    url: `https://huggingface.co/ggerganov/whisper.cpp/resolve/${MODEL_REVISION}/${details.filename}`,
    license: "MIT",
  });

/** Multilingual artifacts; sizes and SHA-256 are the official repository's pinned LFS metadata. */
export const MODEL_CATALOG: readonly LocalModelArtifact[] = Object.freeze([
  artifact({
    id: "whisper-tiny-q5_1",
    name: "Tiny · 가벼운 PC",
    tier: "light",
    description:
      "처리 부담을 줄이는 선택입니다. 한국어와 전문 용어는 더 많은 교정이 필요할 수 있습니다.",
    hardware_hint: "메모리 4GB 이상 · 저전력 CPU에서 먼저 시도",
    filename: "ggml-tiny-q5_1.bin",
    bytes: 32152673,
    sha256: "818710568da3ca15689e31a743197b520007872ff9576237bda97bd1b469c3d7",
  }),
  artifact({
    id: "whisper-base-q5_1",
    name: "Base · 일반 PC",
    tier: "balanced",
    description: "모델 크기와 인식 품질 사이의 균형을 위한 선택입니다.",
    hardware_hint: "메모리 8GB 이상 · 일반 노트북에서 먼저 시도",
    filename: "ggml-base-q5_1.bin",
    bytes: 59707625,
    sha256: "422f1ae452ade6f30a004d7e5c6a43195e4433bc370bf23fac9cc591f01a8898",
  }),
  artifact({
    id: "whisper-small-q5_1",
    name: "Small · 여유 있는 PC",
    tier: "quality",
    description:
      "인식 품질을 우선하는 선택입니다. CPU에 따라 자막이 늦어질 수 있습니다.",
    hardware_hint: "메모리 16GB 이상 · 성능 여유가 있는 CPU에서 시도",
    filename: "ggml-small-q5_1.bin",
    bytes: 190085487,
    sha256: "ae85e4a935d7a567bd102fe55afc16bb595bdb618e11b2fc7591bc08120411bb",
  }),
  artifact({
    id: "whisper-medium-q5_0",
    name: "Medium · 품질 비교",
    tier: "quality",
    description:
      "Small과 인식 결과를 비교할 수 있는 더 큰 모델입니다. CPU에서는 처리 시간이 늘 수 있으므로 실제 음성으로 확인하세요.",
    hardware_hint: "메모리 16GB 이상 · 고성능 CPU 또는 GPU 사용 환경에서 검토",
    filename: "ggml-medium-q5_0.bin",
    bytes: 539212467,
    sha256: "19fea4b380c3a618ec4723c3eef2eb785ffba0d0538cf43f8f235e7b3b34220f",
  }),
  artifact({
    id: "whisper-large-v3-turbo-q5_0",
    name: "Large v3 Turbo · 고성능 PC",
    tier: "quality",
    description:
      "인식 품질과 처리 속도를 비교할 고용량 모델입니다. CPU에서도 실행할 수 있으며, GPU 환경에서도 실측 후 선택하세요.",
    hardware_hint:
      "메모리 16GB 이상 · GPU 사용 환경 우선 검토, 실시간 속도는 별도 확인",
    filename: "ggml-large-v3-turbo-q5_0.bin",
    bytes: 574041195,
    sha256: "394221709cd5ad1f40c46e6031ca61bce88931e6e088c188294c6d5a55ffa7e2",
  }),
]);

// Preserve the original default and filename for existing installations.
export const MODEL_MANIFEST = getModelManifest("whisper-small-q5_1");

export function getModelManifest(id: string): LocalModelArtifact {
  const model = MODEL_CATALOG.find((entry) => entry.id === id);
  if (!model) throw new Error("INVALID_LOCAL_MODEL");
  return model;
}

export const NATIVE_MANIFEST = Object.freeze({
  engine: "whisper.cpp",
  version: "v1.9.2",
  filename: "whisper-bin-x64.zip",
  bytes: 8194445,
  sha256: "49dcc16de826f20bd53d44f947a1ae49dfa81f86cad67a64d80820cb192d674a",
  executableSha256:
    "95e3c0b0e778ad9499eb0125f97c1dcf437dd9eb4ea77050b043574f93c2631d",
  vadExecutable: "whisper-vad-speech-segments.exe",
  vadExecutableBytes: 362496,
  vadExecutableSha256:
    "eabdeb78a9876c51b1ed2d410901bfc713634ed3ec7be3aefcb73517ec602106",
  url: "https://github.com/ggml-org/whisper.cpp/releases/download/v1.9.2/whisper-bin-x64.zip",
});

// Official whisper.cpp VAD conversion, pinned to its repository LFS metadata.
// This small model ships with the application and does not replace any STT model.
export const VAD_MANIFEST = Object.freeze({
  id: "silero-v6.2.0",
  filename: "ggml-silero-v6.2.0.bin",
  repository: "ggml-org/whisper-vad",
  revision: "9ffd54a1e1ee413ddf265af9913beaf518d1639b",
  bytes: 885098,
  sha256: "2aa269b785eeb53a82983a20501ddf7c1d9c48e33ab63a41391ac6c9f7fb6987",
  url: "https://huggingface.co/ggml-org/whisper-vad/resolve/9ffd54a1e1ee413ddf265af9913beaf518d1639b/ggml-silero-v6.2.0.bin",
  license: "MIT",
  licenseUrl:
    "https://raw.githubusercontent.com/snakers4/silero-vad/v6.2/LICENSE",
  licenseBytes: 1075,
  licenseSha256:
    "2e63e9a38b6e8fc0c7bc37ce174caca1862870856c6daf5697cfb785e925520b",
});

export const VCRT_MANIFEST = Object.freeze({
  version: "14.0.33321.0",
  filename: "Microsoft.VCLibs.x64.14.00.Desktop.appx",
  bytes: 6764349,
  sha256: "b56a9101f706f9d95f815f5b7fa6efbac972e86573d378b96a07cff5540c5961",
  url: "https://download.microsoft.com/download/4/7/c/47c6134b-d61f-4024-83bd-b9c9ea951c25/Microsoft.VCLibs.x64.14.00.Desktop.appx",
});
