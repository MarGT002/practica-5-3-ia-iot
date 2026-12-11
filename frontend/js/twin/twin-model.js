import { GLTFLoader, Group, Mesh, CylinderGeometry, MeshStandardMaterial, PointLight, Vector3, Quaternion } from '../vendor/three-bundle.min.js';

/**
 * Carga del modelo articulado (GLB generado desde modelo/excavadora_970.scad) y aplicación de la pose.
 * Solo geometría: no sabe nada de red, comandos ni DOM.
 *
 * Jerarquía (nombres estables):
 *   excavator → chassis, track_left/right (→ ruedas), turret_pivot (→ turret, cab, boom_pivot → boom,
 *   stick_pivot → stick, bucket_pivot → bucket). Pivotes en el centro de cada pasador; brazos sobre su eje X local.
 *   anchor_* = anclajes de los pistones (los cilindros se dibujan aquí entre sus anclajes reales).
 */
export const NODE_NAMES = Object.freeze(['excavator', 'chassis', 'track_left', 'track_right', 'turret_pivot', 'turret', 'cab',
  'boom_pivot', 'boom', 'stick_pivot', 'stick', 'bucket_pivot', 'bucket']);
const PISTONS = Object.freeze([
  ['boom_cyl', 'anchor_boom_cyl_base', 'anchor_boom_cyl_rod', 0.0019],
  ['stick_cyl', 'anchor_stick_cyl_base', 'anchor_stick_cyl_rod', 0.0016],
  ['bucket_cyl', 'anchor_bucket_cyl_base', 'anchor_bucket_cyl_rod', 0.0013]
]);
const WHEEL_R = { sprocket: 0.005, idler: 0.0055, roller: 0.0025, roller_top: 0.00175 };   // m (del .scad)

export async function loadExcavator(url, onProgress) {
  const gltf = await new GLTFLoader().loadAsync(url, (e) => { if (e.total) onProgress?.(e.loaded / e.total); });
  return new ExcavatorModel(gltf.scene);
}

export class ExcavatorModel {
  constructor(scene) {
    this.scene = scene;
    const find = (n) => scene.getObjectByName(n);
    this.nodes = Object.fromEntries(NODE_NAMES.map((n) => [n, find(n)]));
    const missing = NODE_NAMES.filter((n) => !this.nodes[n]);
    if (missing.length) throw new Error(`El modelo no tiene los nodos: ${missing.join(', ')}`);
    this.root = this.nodes.excavator;
    scene.traverse((o) => { if (o.isMesh) { o.castShadow = true; o.receiveShadow = true; } });

    // Ruedas de cada oruga (giran según el recorrido de su lado)
    this.wheels = { left: [], right: [] };
    for (const side of ['left', 'right']) {
      this.nodes[`track_${side}`].children.forEach((c) => {
        const kind = c.name.replace(`track_${side}_`, '').replace(/_\d+$/, '');
        if (WHEEL_R[kind]) this.wheels[side].push({ node: c, r: WHEEL_R[kind] });
      });
    }

    // LED de la jaula (LUCES)
    this.led = null;
    scene.traverse((o) => { if (o.isMesh && o.material?.name === 'led') this.led = o; });
    if (this.led) {
      this.led.material = this.led.material.clone();
      this.led.material.emissive.set(0xe6ee3a);
      this.ledLight = new PointLight(0xf2f56a, 0, 0.25, 2);
      this.led.add(this.ledLight);
    }

    // Pistones: camisa negra + vástago plateado entre anclajes
    const barrelMat = new MeshStandardMaterial({ color: 0x1f1f1f, roughness: 0.5, metalness: 0.3 });
    const rodMat = new MeshStandardMaterial({ color: 0xc9ccd0, roughness: 0.25, metalness: 0.9 });
    this.pistons = PISTONS.map(([name, a, b, r]) => {
      const A = find(a);
      const B = find(b);
      if (!A || !B) return null;
      const g = new Group();
      g.name = name;
      const barrel = new Mesh(new CylinderGeometry(r, r, 1, 14), barrelMat);
      const rod = new Mesh(new CylinderGeometry(r * 0.5, r * 0.5, 1, 10), rodMat);
      barrel.castShadow = rod.castShadow = true;
      g.add(barrel, rod);
      this.root.add(g);
      return { g, A, B, barrel, rod, rest: null };
    }).filter(Boolean);
    this.#tmpA = new Vector3();
    this.#tmpB = new Vector3();
    this.#q = new Quaternion();
    this.#up = new Vector3(0, 1, 0);
    this.base = { turretY: this.nodes.turret_pivot.position.y };
  }

  #tmpA; #tmpB; #q; #up;

  /** Aplica la pose del gemelo (ver TwinMotion.state). `extra` = { sway, bob } solo visual (demo). */
  setPose(s, now, extra = {}) {
    const N = this.nodes;
    N.excavator.position.set(s.x, 0, s.z);
    N.excavator.rotation.set(0, s.heading, 0);
    N.turret_pivot.rotation.set(0, s.cabin + (extra.sway ?? 0), 0);
    // Vibración leve con el motor encendido (representación)
    N.turret_pivot.position.y = this.base.turretY + (s.power ? Math.sin(now / 25) * 0.00015 : 0);
    N.boom_pivot.rotation.set(-(s.boom + (extra.bob ?? 0)), 0, 0);
    N.stick_pivot.rotation.set(-s.stick, 0, 0);
    N.bucket_pivot.rotation.set(-s.bucket, 0, 0);
    for (const w of this.wheels.left) w.node.rotation.x = s.trackL / w.r;
    for (const w of this.wheels.right) w.node.rotation.x = s.trackR / w.r;
    if (this.led) {
      this.led.material.emissiveIntensity = s.lights ? 3 : 0;
      this.ledLight.intensity = s.lights ? 0.08 : 0;
    }
    this.root.updateMatrixWorld(true);
    for (const p of this.pistons) this.#piston(p);
  }

  #piston(p) {
    p.A.getWorldPosition(this.#tmpA);
    p.B.getWorldPosition(this.#tmpB);
    this.root.worldToLocal(this.#tmpA);
    this.root.worldToLocal(this.#tmpB);
    const d = this.#tmpB.clone().sub(this.#tmpA);
    const len = d.length();
    if (p.rest === null) p.rest = len;
    const barrel = p.rest * 0.62;                    // la camisa no cambia de largo; el vástago sale o entra
    p.g.position.copy(this.#tmpA);
    p.g.quaternion.copy(this.#q.setFromUnitVectors(this.#up, d.normalize()));
    p.barrel.scale.y = barrel;
    p.barrel.position.y = barrel / 2;
    const rodLen = Math.max(0.001, len - barrel * 0.85);
    p.rod.scale.y = rodLen;
    p.rod.position.y = barrel * 0.85 + rodLen / 2;
  }
}
