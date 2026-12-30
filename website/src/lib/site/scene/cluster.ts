import * as THREE from 'three';
import type { Point } from './route';
import { createBlocks, createStage } from './stage';

/**
 * What runs where. Each service is a slab of small blocks, so it can fly away (nobody needs it) or
 * fall apart (`kill -9`).
 */

export type Tone = 'mine' | 'sky' | 'red' | 'data';

/** In pixels of the HTML layer. */
export interface Slab {
  tone: Tone;
  x: number;
  y: number;
  w: number;
  h: number;
  /** Height above the ground, and more of it while it works. */
  top: number;
  lift: number;
  /** 0: here, 1: gone. */
  gone: number;
  /** It goes by falling apart. */
  fall: boolean;
  /** A steady light, and one that runs over it. */
  glow: number;
  lit: number;
}

export interface Wire {
  points: Point[];
  on: boolean;
  /** Where the light on it is, 0 to 1. */
  at: number | null;
}

export interface View {
  /** Rotation and depth of the whole picture. */
  rx: number;
  ry: number;
  z: number;
  /** Where the mouse is, -1 to 1. */
  mouseX: number;
  mouseY: number;
}

const color = (hex: string) => new THREE.Color(hex);
const TONES: Record<Tone, { paint: THREE.Color; light: THREE.Color }> = {
  mine: { paint: color('#2a323d'), light: color('#e6eeff') },
  sky: { paint: color('#1187c7'), light: color('#38bdf8') },
  red: { paint: color('#4a0d18'), light: color('#ff3d58') },
  data: { paint: color('#232b36'), light: color('#bfe9ff') },
};
const WIRE = color('#3a4451');
const DEPTH = 24;

/** From pixels of the layer to the world. */
type Axis = (value: number) => number;

/** The same number between 0 and 1 for the same seed. */
const chance = (seed: number) => {
  const x = Math.sin(seed * 91.7 + 4.1) * 43758.5453;
  return x - Math.floor(x);
};
const smooth = (t: number) => {
  const c = Math.max(0, Math.min(1, t));
  return c * c * (3 - 2 * c);
};

export function createCluster(
  canvas: HTMLCanvasElement,
  layer: HTMLElement,
  { tint, cell }: { tint: string /** Size of a block in px. */; cell: number },
) {
  const stage = createStage(canvas, { tint, bloom: 0.3, exposure: 1.1 });
  if (!stage) return null;
  stage.key.intensity = 1.6;
  stage.scene.environmentIntensity = 0.45;

  const group = new THREE.Group();
  const ground = new THREE.Mesh(
    new THREE.PlaneGeometry(1, 1),
    new THREE.MeshPhysicalMaterial({ color: '#05070a', roughness: 0.62, specularIntensity: 0.35 }),
  );
  ground.receiveShadow = true;
  ground.position.z = -24;
  const cubes = createBlocks(3200, { roughness: 0.42, clearcoat: 0.55, rim: 0.34 });
  const wireBlocks = createBlocks(900, { roughness: 0.3, rim: 0.3 });
  group.add(ground, cubes.mesh, wireBlocks.mesh);
  stage.scene.add(group);

  const view: View = { rx: 0, ry: 0, z: 0, mouseX: 0, mouseY: 0 };
  const eye = { x: 0, y: 0 };

  const drawSlabs = (slabs: Slab[], seconds: number, X: Axis, Y: Axis) => {
    let n = 0;
    slabs.forEach((slab, s) => {
      if (slab.gone >= 1 || slab.w < 2) return;
      const seed = (s + 1) * 1000;
      const { paint, light } = TONES[slab.tone];
      const columns = Math.max(1, Math.round(slab.w / cell));
      const rows = Math.max(1, Math.round(slab.h / cell));
      const w = slab.w / columns;
      const h = slab.h / rows;
      for (let i = 0; i < columns; i++) {
        for (let j = 0; j < rows && n < cubes.count; j++) {
          const r = chance(seed + i * 31 + j);
          const r2 = chance(seed + i * 7 + j * 53);
          const gone = smooth(slab.gone * 1.5 - r * 0.5);
          if (gone >= 1) continue;
          let x = X(slab.x - slab.w / 2 + (i + 0.5) * w);
          let y = Y(slab.y - slab.h / 2 + (j + 0.5) * h);
          let z = slab.top + slab.lift - 10;
          let size = 1;
          if (gone > 0 && slab.fall) {
            const f = gone * 1.5;
            x += (r - 0.5) * 300 * f + ((i + 0.5) / columns - 0.5) * 160 * f;
            y -= 170 * f * f * r2;
            z = Math.max(-16 - r * 6, z + 260 * f * r2 - 330 * f * f * (0.5 + r));
            size = 1 - Math.max(0, gone - 0.72) * 3.5;
          } else if (gone > 0) {
            x += (r2 - 0.5) * 180 * gone;
            y += (r - 0.3) * 160 * gone;
            z += gone * (260 + r * 620);
            size = 1 - gone;
          }
          if (size <= 0) continue;
          const wave = slab.lit * (0.55 + 0.45 * Math.sin(seconds * 5 - (i + j) * 0.55));
          const burst = slab.fall ? Math.sin(Math.PI * Math.min(1, gone * 1.4)) * 0.8 : 0;
          cubes.place(n, x, y, z, (w - 0.9) * size, (h - 0.9) * size, DEPTH * size);
          cubes.paint(n, paint, 0.93 + r * 0.14);
          cubes.light(n, light, slab.glow + wave * 0.5 + burst);
          n++;
        }
      }
    });
    cubes.draw(n);
  };

  const drawWires = (wires: Wire[], X: Axis, Y: Axis) => {
    let n = 0;
    for (const { points, on, at } of wires) {
      if (!on) continue;
      points.forEach(([x, y], i) => {
        if (n >= wireBlocks.count) return;
        // a wire without a pulse glows a little
        const behind = at === null ? 9 : (at - i / points.length) * points.length;
        const near = behind > -1 && behind < 16;
        const strength = near ? Math.exp(-Math.max(0, behind) * 0.28) : 0;
        wireBlocks.place(n, X(x), Y(y), -18 + strength * 6, 8, 8, 9);
        wireBlocks.paint(n, WIRE);
        wireBlocks.light(n, TONES.sky.light, strength * 1.9);
        n++;
      });
    }
    wireBlocks.draw(n);
  };

  return {
    view,
    resize: () => stage.resize(),
    dispose: () => stage.dispose(),
    frame({ slabs, wires }: { slabs: Slab[]; wires: Wire[] }, seconds: number, step: number) {
      const follow = 1 - Math.exp(-step * 3.5);
      eye.x += (view.mouseX - eye.x) * follow;
      eye.y += (view.mouseY - eye.y) * follow;
      const rx = view.rx + eye.y * 0.045;
      const ry = view.ry + eye.x * 0.06;
      group.rotation.set(rx, ry, 0);
      group.position.z = view.z;
      layer.style.transform = [
        `perspective(${stage.distance.toFixed(2)}px)`,
        `translateZ(${view.z.toFixed(2)}px)`,
        `rotateX(${(-rx).toFixed(5)}rad)`,
        `rotateY(${ry.toFixed(5)}rad)`,
        'translateZ(8px)',
      ].join(' ');

      const { clientWidth: width, clientHeight: height } = layer;
      ground.scale.set(width * 2.6, height * 2.6, 1);
      const X = (x: number) => x - width / 2;
      const Y = (y: number) => height / 2 - y;
      drawSlabs(slabs, seconds, X, Y);
      drawWires(wires, X, Y);
      stage.render(step);
    },
  };
}

export type Cluster = NonNullable<ReturnType<typeof createCluster>>;
