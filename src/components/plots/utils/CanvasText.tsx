import { useMemo, useEffect, useRef, Children, JSX } from 'react';
import * as THREE from 'three/webgpu';
import { computeAntiMirrorFlip } from '@/lib/cinematicCamera';

type Props = {
  children: React.ReactNode;
  fontSize?: number;           // world units (same meaning as drei's fontSize)
  color?: string;
  anchorX?: 'left' | 'center' | 'right';
  anchorY?: 'top' | 'middle' | 'bottom';
  font?: string;               // CSS font-family
  resolution?: number;         // canvas px per em; raise for crisper text
  /** Prevent horizontal mirroring when viewed from the back face by any camera (including isolated export cameras). */
  preventMirror?: boolean;
  /** Keep horizontal/planar 3D labels reading left-to-right when orbiting behind the volume. */
  keepUpright?: boolean;
  /** Optional hook invoked right before rendering with the actual rendering camera (live or export). */
  onBeforeCameraRender?: (renderer: any, scene: THREE.Scene, camera: THREE.Camera) => void;
} & Omit<JSX.IntrinsicElements['group'], 'children'>;

const UNIT_PLANE = new THREE.PlaneGeometry(1, 1);

export function CanvasText({
  children, fontSize = 0.1, color = '#fff',
  anchorX = 'center', anchorY = 'middle',
  font = 'sans-serif', resolution = 128,
  preventMirror = true,
  keepUpright = false,
  onBeforeCameraRender,
  ...meshProps
}: Props) {
    const groupRef = useRef<THREE.Group | null>(null);
    const meshRef = useRef<THREE.Mesh | null>(null);
    const preventMirrorRef = useRef(preventMirror);
    const keepUprightRef = useRef(keepUpright);
    const onBeforeCameraRenderRef = useRef(onBeforeCameraRender);
    preventMirrorRef.current = preventMirror;
    keepUprightRef.current = keepUpright;
    onBeforeCameraRenderRef.current = onBeforeCameraRender;

    const content = typeof children === 'string' || typeof children === 'number'
      ? String(children)
      : Children.toArray(children).join('');
    const { texture, canvasWidth, canvasHeight } = useMemo(() => {
        const pad = resolution * 0.1;
        const ctx = document.createElement('canvas').getContext('2d')!;
        ctx.font = `${resolution}px ${font}`;
        const textW = ctx.measureText(content).width;
        const canvas = ctx.canvas;
        canvas.width = Math.ceil(textW + pad * 2);
        canvas.height = Math.ceil(resolution * 1.4);

        // resizing resets context state, so set it again
        ctx.font = `${resolution}px ${font}`;
        ctx.fillStyle = color;
        ctx.textAlign = 'center';
        ctx.textBaseline = 'middle';
        ctx.fillText(content, canvas.width / 2, canvas.height / 2);

        const tex = new THREE.CanvasTexture(canvas);
        tex.colorSpace = THREE.SRGBColorSpace;
        tex.anisotropy = 8;
        tex.generateMipmaps = true;
        tex.minFilter = THREE.LinearMipmapLinearFilter;

        return { texture: tex, canvasWidth: canvas.width, canvasHeight: canvas.height };
    }, [content, color, font, resolution]);

  const scaleFactor = fontSize / resolution; // px -> world units
  const width = canvasWidth * scaleFactor;
  const height = canvasHeight * scaleFactor;
  const offsetX = anchorX === 'left' ? width / 2 : anchorX === 'right' ? -width / 2 : 0;
  const offsetY = anchorY === 'top' ? -height / 2 : anchorY === 'bottom' ? height / 2 : 0;

  useEffect(() => () => texture.dispose(), [texture]);

  useEffect(() => {
    const mesh = meshRef.current;
    if (!mesh) return;
    const prevHook = mesh.onBeforeRender;
    mesh.onBeforeRender = (renderer, scene, camera, geometry, material, group) => {
      if (onBeforeCameraRenderRef.current) {
        onBeforeCameraRenderRef.current(renderer, scene, camera);
      }
      const parent = groupRef.current;
      if (parent && preventMirrorRef.current) {
        parent.updateMatrixWorld(false);
        const { flipY, flipZ } = computeAntiMirrorFlip({
          parentMatrixWorld: parent.matrixWorld,
          camera,
          keepUpright: keepUprightRef.current,
        });
        const targetRotY = flipY ? Math.PI : 0;
        const targetRotZ = flipZ ? Math.PI : 0;
        if (mesh.rotation.y !== targetRotY || mesh.rotation.z !== targetRotZ) {
          mesh.rotation.set(0, targetRotY, targetRotZ);
          mesh.updateMatrix();
          mesh.matrixWorld.multiplyMatrices(parent.matrixWorld, mesh.matrix);
        }
      }
      mesh.modelViewMatrix.multiplyMatrices(camera.matrixWorldInverse, mesh.matrixWorld);
      if (typeof prevHook === 'function') {
        prevHook.call(mesh, renderer, scene, camera, geometry, material, group);
      }
    };
    return () => {
      mesh.onBeforeRender = prevHook;
    };
  }, []);

  return (
    <group ref={groupRef} {...meshProps} >
      <mesh ref={meshRef} geometry={UNIT_PLANE} position={[offsetX, offsetY, 0]}
        scale={[width, height, 1]}>
      <meshBasicMaterial
        map={texture}
        transparent
        depthTest={true}
        depthWrite={false}
        toneMapped={false}
        side={THREE.DoubleSide}
      />
    </mesh>
    </group>
    
  );
}