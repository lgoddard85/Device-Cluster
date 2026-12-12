import type { DevicePlatform } from '../shared/types';

export function detectDevicePlatform(): DevicePlatform {
  if (typeof navigator === 'undefined') return 'desktop';
  const ua = navigator.userAgent.toLowerCase();
  if (ua.includes('cros')) return 'chromebook';
  if (ua.includes('android')) return 'android';
  if (/iphone|ipad|ipod/.test(ua)) return 'ios';
  return 'desktop';
}

export function getPlatformLabel(platform: DevicePlatform): string {
  switch (platform) {
    case 'chromebook':
      return 'Chromebook';
    case 'android':
      return 'Android';
    case 'ios':
      return 'iOS';
    default:
      return 'Desktop';
  }
}

export function getDefaultDeviceName(platform: DevicePlatform, cores: number): string {
  const label = getPlatformLabel(platform);
  return `${label} (${cores}c)`;
}

export function getOrCreateNodeId(): string {
  try {
    const existing = sessionStorage.getItem('pocketgrid_node_id');
    if (existing) return existing;
    const created = `node-${Math.random().toString(36).slice(2, 8)}-${Date.now().toString(36).slice(-4)}`;
    sessionStorage.setItem('pocketgrid_node_id', created);
    return created;
  } catch {
    return `node-${Math.random().toString(36).slice(2, 10)}`;
  }
}

export function getInitialClusterId(): string {
  try {
    const params = new URLSearchParams(window.location.search);
    const fromUrl = params.get('cluster');
    if (fromUrl && fromUrl.trim()) {
      const normalized = fromUrl.trim().toUpperCase().replace(/[^A-Z0-9-]/g, '').slice(0, 24);
      if (normalized) {
        localStorage.setItem('pocketgrid_cluster_id', normalized);
        return normalized;
      }
    }
    const stored = localStorage.getItem('pocketgrid_cluster_id');
    if (stored) return stored;
  } catch {
    // ignore storage errors
  }
  return 'HOME-GRID';
}

export function getStoredDeviceName(platform: DevicePlatform, cores: number): string {
  try {
    const stored = localStorage.getItem('pocketgrid_device_name');
    if (stored && stored.trim()) return stored.trim();
  } catch {
    // ignore
  }
  return getDefaultDeviceName(platform, cores);
}
