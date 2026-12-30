import { renderTowerView } from '../components/towerRenderer.js';

/**
 * P3: Tower Renderer Architecture Adapter.
 * Keeps V0.3 on the lightweight, mobile-first 2.5D architectural cutaway renderer (`2.5d`),
 * while providing a clean pluggable contract for a future WebGL/Three.js interactive 3D tower (`3d`)
 * without coupling data providers or business logic to SVG markup.
 */

export class Svg25DRenderer {
  constructor() {
    this.mode = '2.5d';
    this.label = '2.5D 建築剖面引擎（作用中）';
  }

  isSupported() {
    return true;
  }

  render(viewModel) {
    return renderTowerView(viewModel);
  }
}

export class WebGL3DRendererStub {
  constructor() {
    this.mode = '3d';
    this.label = '3D 互動大樓引擎（V1.0 預留擴充介面）';
  }

  isSupported() {
    return false;
  }

  render() {
    throw new Error('3D 引擎目前僅預留擴充介面，V0.3 維持輕量化 2.5D 渲染');
  }
}

export function createTowerSceneAdapter(preferredMode = '2.5d') {
  const r25 = new Svg25DRenderer();
  const r3 = new WebGL3DRendererStub();

  const active = preferredMode === '3d' && r3.isSupported() ? r3 : r25;

  return {
    activeMode: active.mode,
    activeLabel: active.label,
    supportedModes: ['2.5d'],
    reservedModes: ['3d'],
    render(viewModel) {
      return active.render(viewModel);
    }
  };
}
