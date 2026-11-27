import type { BreedId, BreedSpec } from '../types';

/**
 * 三个春用蚕品种。差异体现在发育节奏、体型、环纹密度与体色上,
 * 环纹数量直接影响 8Mbps 码率下的清晰度压力。
 */
export const BREEDS: Record<BreedId, BreedSpec> = {
  haoyue: {
    id: 'haoyue',
    name: '皓月 × 菁松(多化性白蚕)',
    instarScale: 1.0,
    bodyLength: 92,
    ringCount: 9,
    bodyTint: [232, 235, 225],
  },
  jingsong: {
    id: 'jingsong',
    name: '菁松 × 皓月(粗壮型)',
    instarScale: 1.08,
    bodyLength: 104,
    ringCount: 7,
    bodyTint: [225, 228, 212],
  },
  baiyu: {
    id: 'baiyu',
    name: '白玉(细纹限性品种)',
    instarScale: 0.94,
    bodyLength: 84,
    ringCount: 12,
    bodyTint: [240, 240, 232],
  },
};

export const BREED_LIST: BreedSpec[] = [BREEDS.haoyue, BREEDS.jingsong, BREEDS.baiyu];
