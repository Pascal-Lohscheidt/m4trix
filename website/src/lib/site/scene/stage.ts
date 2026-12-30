import * as THREE from 'three';
import { RoundedBoxGeometry } from 'three/addons/geometries/RoundedBoxGeometry.js';
import { EffectComposer } from 'three/addons/postprocessing/EffectComposer.js';
import { OutputPass } from 'three/addons/postprocessing/OutputPass.js';
import { RenderPass } from 'three/addons/postprocessing/RenderPass.js';
import { UnrealBloomPass } from 'three/addons/postprocessing/UnrealBloomPass.js';

/**
 * The 3D base of a picture. World units are CSS pixels: at z = 0 one unit is one pixel, so an HTML
 * layer with the same rotation lies exactly on the 3D blocks and keeps its text sharp.
 */

const FIELD_OF_VIEW = 28;

/** A dark studio: a big soft box above and a strip on each side, so that blocks have something to reflect. */
function studio(renderer: THREE.WebGLRenderer, tint: string): THREE.Texture {
  const scene = new THREE.Scene();
  scene.background = new THREE.Color('#020304');
  const lamp = (
    [width, height]: [number, number],
    position: [number, number, number],
    color: string,
    power: number,
  ) => {
    const mesh = new THREE.Mesh(
      new THREE.PlaneGeometry(width, height),
      new THREE.MeshBasicMaterial({
        color: new THREE.Color(color).multiplyScalar(power),
        side: THREE.DoubleSide,
      }),
    );
    mesh.position.set(...position);
    mesh.lookAt(0, 0, 0);
    scene.add(mesh);
  };
  lamp([9, 3.2], [-4, 8, 1], '#ffffff', 5);
  lamp([1.1, 9], [-9, 2, 4], '#dfe9ff', 7);
  lamp([1.4, 7], [9, 1, 1], tint, 5);
  lamp([12, 0.7], [0, -5, 7], '#aab4c8', 1.2);
  lamp([5, 0.5], [5, 6, -7], '#ffffff', 6);

  const generator = new THREE.PMREMGenerator(renderer);
  const { texture } = generator.fromScene(scene, 0.03);
  generator.dispose();
  scene.traverse((object) => {
    if (!(object instanceof THREE.Mesh)) return;
    object.geometry.dispose();
    object.material.dispose();
  });
  return texture;
}

export interface Stage {
  scene: THREE.Scene;
  key: THREE.DirectionalLight;
  /** Distance of the camera, which is the CSS perspective of the HTML layer. */
  distance: number;
  resize(): void;
  /** `step` in seconds. A computer that cannot keep up gets fewer pixels, not fewer frames. */
  render(step: number): void;
  dispose(): void;
}

/** Null without WebGL. */
export function createStage(
  canvas: HTMLCanvasElement,
  { tint, bloom, exposure }: { tint: string; bloom: number; exposure: number },
): Stage | null {
  let renderer: THREE.WebGLRenderer;
  try {
    renderer = new THREE.WebGLRenderer({
      canvas,
      antialias: false,
      powerPreference: 'high-performance',
    });
  } catch {
    return null;
  }
  renderer.toneMapping = THREE.ACESFilmicToneMapping;
  renderer.toneMappingExposure = exposure;
  renderer.setClearColor(0x000000, 1);
  renderer.shadowMap.enabled = true;
  renderer.shadowMap.type = THREE.PCFSoftShadowMap;

  const scene = new THREE.Scene();
  const camera = new THREE.PerspectiveCamera(FIELD_OF_VIEW, 1, 10, 20000);
  const environment = studio(renderer, tint);
  scene.environment = environment;

  const key = new THREE.DirectionalLight('#ffffff', 2.4);
  key.castShadow = true;
  key.shadow.mapSize.set(2048, 2048);
  key.shadow.radius = 5;
  key.shadow.bias = -0.0006;
  key.shadow.normalBias = 1.2;
  scene.add(key, key.target);

  const target = new THREE.WebGLRenderTarget(4, 4, { type: THREE.HalfFloatType, samples: 4 });
  const composer = new EffectComposer(renderer, target);
  composer.addPass(new RenderPass(scene, camera));
  const glow = new UnrealBloomPass(new THREE.Vector2(4, 4), bloom, 0.7, 0.9);
  composer.addPass(glow);
  composer.addPass(new OutputPass());

  let pixelRatio = Math.min(1.75, devicePixelRatio || 1);
  let slowFrames = 0;
  let frames = 0;

  const stage: Stage = {
    scene,
    key,
    distance: 1000,
    resize() {
      const { clientWidth: w, clientHeight: h } = canvas;
      if (!w || !h) return;
      stage.distance = h / 2 / Math.tan((FIELD_OF_VIEW * Math.PI) / 360);
      camera.aspect = w / h;
      camera.position.set(0, 0, stage.distance);
      camera.near = stage.distance / 20;
      camera.far = stage.distance * 6;
      camera.updateProjectionMatrix();
      renderer.setPixelRatio(pixelRatio);
      composer.setPixelRatio(pixelRatio);
      renderer.setSize(w, h, false);
      composer.setSize(w, h);
      const reach = Math.max(w, h) * 0.75;
      const light = key.shadow.camera;
      light.left = light.bottom = -reach;
      light.right = light.top = reach;
      light.near = 1;
      light.far = reach * 6;
      light.updateProjectionMatrix();
      key.position.set(-w * 0.3, h * 1.1, Math.max(w, h) * 1.1);
    },
    render(step) {
      if (!canvas.clientWidth) return;
      composer.render();
      if (++frames <= 30 || step <= 0.028) {
        slowFrames = Math.max(0, slowFrames - 1);
        return;
      }
      if (++slowFrames > 40 && pixelRatio > 0.9) {
        pixelRatio = Math.max(0.9, pixelRatio * 0.8);
        slowFrames = 0;
        stage.resize();
      }
    },
    dispose() {
      scene.traverse((object) => {
        if (!(object instanceof THREE.Mesh)) return;
        object.geometry.dispose();
        for (const material of [object.material].flat()) material.dispose();
      });
      environment.dispose();
      glow.dispose();
      target.dispose();
      composer.dispose();
      renderer.dispose();
      renderer.forceContextLoss();
    },
  };
  stage.resize();
  return stage;
}

/** Many rounded blocks in one draw call. Size, colour and light of each can change in every frame. */
export function createBlocks(
  count: number,
  {
    roughness,
    clearcoat = 0.7,
    rim,
  }: { roughness: number; clearcoat?: number /** Light at the edges. */; rim: number },
) {
  const box = new RoundedBoxGeometry(2, 2, 2, 3, 0.5);
  const corners = box.getAttribute('position');
  const geometry = new THREE.InstancedBufferGeometry();
  geometry.index = box.index;
  geometry.setAttribute('normal', box.getAttribute('normal'));
  geometry.setAttribute('uv', box.getAttribute('uv'));
  // only the sign of a corner: the shader puts size and radius in, so that corners stay round
  geometry.setAttribute(
    'position',
    new THREE.BufferAttribute(Float32Array.from(corners.array, Math.sign), 3),
  );
  geometry.instanceCount = 0;

  const attribute = (name: string) => {
    const buffer = new THREE.InstancedBufferAttribute(new Float32Array(count * 3), 3);
    buffer.setUsage(THREE.DynamicDrawUsage);
    geometry.setAttribute(name, buffer);
    return buffer;
  };
  const position = attribute('aPos');
  const half = attribute('aHalf');
  const color = attribute('aColor');
  const light = attribute('aLight');

  const vertex = (shader: string) =>
    shader
      .replace(
        '#include <common>',
        `#include <common>
        attribute vec3 aPos, aHalf, aColor, aLight;
        varying vec3 vCol, vLit;`,
      )
      .replace(
        '#include <begin_vertex>',
        `float radius = min(2.0, min(aHalf.x, min(aHalf.y, aHalf.z)));
        vec3 transformed = position * (aHalf - radius) + normal * radius + aPos;
        vCol = aColor;
        vLit = aLight;`,
      );
  const material = new THREE.MeshPhysicalMaterial({
    roughness,
    metalness: 0.15,
    clearcoat,
    clearcoatRoughness: 0.22,
  });
  material.onBeforeCompile = (shader) => {
    shader.uniforms.uRim = { value: rim };
    shader.vertexShader = vertex(shader.vertexShader);
    shader.fragmentShader = shader.fragmentShader
      .replace(
        '#include <common>',
        `#include <common>
        varying vec3 vCol, vLit;
        uniform float uRim;`,
      )
      .replace('#include <color_fragment>', 'diffuseColor.rgb *= vCol;')
      .replace(
        '#include <emissivemap_fragment>',
        `float edge = pow(1.0 - clamp(dot(normal, normalize(vViewPosition)), 0.0, 1.0), 2.6);
        totalEmissiveRadiance += vLit * (0.72 + 0.9 * edge) + vCol * edge * uRim;`,
      );
  };
  const depth = new THREE.MeshDepthMaterial({ depthPacking: THREE.RGBADepthPacking });
  depth.onBeforeCompile = (shader) => {
    shader.vertexShader = vertex(shader.vertexShader);
  };

  const mesh = new THREE.Mesh(geometry, material);
  mesh.customDepthMaterial = depth;
  mesh.frustumCulled = false;
  mesh.castShadow = mesh.receiveShadow = true;

  return {
    mesh,
    count,
    place(i: number, x: number, y: number, z: number, w: number, h: number, d: number) {
      position.setXYZ(i, x, y, z);
      half.setXYZ(i, w / 2, h / 2, d / 2);
    },
    paint(i: number, { r, g, b }: THREE.Color, strength = 1) {
      color.setXYZ(i, r * strength, g * strength, b * strength);
    },
    light(i: number, { r, g, b }: THREE.Color, strength: number) {
      light.setXYZ(i, r * strength, g * strength, b * strength);
    },
    /** Shows the first `shown` blocks as they are now. */
    draw(shown: number) {
      geometry.instanceCount = shown;
      for (const buffer of [position, half, color, light]) buffer.needsUpdate = true;
    },
  };
}
