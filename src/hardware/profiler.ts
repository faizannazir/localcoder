import os from "os";
import type { HardwareProfile, HardwareProfiler as IHardwareProfiler, Platform } from "../types/index";
import * as linux from "./linux";
import * as windows from "./windows";
import * as macos from "./macos";

const SAFETY_MARGIN_GB = 0.5;
const SAMPLE_INTERVAL_MS = 7000;
const SAMPLE_CACHE_TTL_MS = 1500;

function currentPlatform(): Platform {
  const p = os.platform();
  if (p === "win32") return "windows";
  if (p === "darwin") return "macos";
  return "linux"; // Phase 0 targets linux/windows/macos only; anything else falls back to linux probes
}

function platformModule(p: Platform) {
  if (p === "windows") return windows;
  if (p === "macos") return macos;
  return linux;
}

function pressureFrom(memoryBudgetGb: number): "low" | "medium" | "high" {
  // Phase 0 thresholds — coarse on purpose, revisit once Phase 6 has real usage data.
  if (memoryBudgetGb >= 4) return "low";
  if (memoryBudgetGb >= 1) return "medium";
  return "high";
}

export class HardwareProfiler implements IHardwareProfiler {
  private listeners: ((p: HardwareProfile) => void)[] = [];
  private timer: ReturnType<typeof setInterval> | null = null;
  private lastProfile: HardwareProfile | null = null;
  private lastSampleAt = 0;
  private staticInfo: {
    platform: Platform;
    ram_total_gb: number;
    os_reserve_gb: number;
    cpu: HardwareProfile["cpu"];
    gpu: HardwareProfile["gpu"];
  } | null = null;

  private getStaticInfo() {
    if (this.staticInfo) return this.staticInfo;
    const platform = currentPlatform();
    const mod = platformModule(platform);
    const gpuInfo = mod.readGpu();
    const cpus = os.cpus();
    const arch = os.arch() === "arm64" ? "arm64" : "x86_64";
    this.staticInfo = {
      platform,
      ram_total_gb: os.totalmem() / 1024 ** 3,
      os_reserve_gb:
        platform === "windows" ? windows.OS_RESERVE_GB : platform === "macos" ? macos.OS_RESERVE_GB : linux.OS_RESERVE_GB,
      cpu: {
        cores: cpus.length,
        arch,
        isa: arch === "arm64" ? ["neon"] : ["sse4.2", "avx2"], // best-effort default; not probed precisely in Phase 0
      },
      gpu: {
        backend: gpuInfo.backend,
        vram_gb: "vram_gb" in gpuInfo ? gpuInfo.vram_gb : undefined,
        unified_memory: "unified_memory" in gpuInfo ? !!gpuInfo.unified_memory : false,
      },
    };
    return this.staticInfo;
  }

  invalidateCache(): void {
    this.lastProfile = null;
    this.lastSampleAt = 0;
  }

  async sample(opts?: { fresh?: boolean }): Promise<HardwareProfile> {
    const now = Date.now();
    if (!opts?.fresh && this.lastProfile && now - this.lastSampleAt < SAMPLE_CACHE_TTL_MS) {
      return this.lastProfile;
    }

    const info = this.getStaticInfo();
    const mod = platformModule(info.platform);
    const availableBytes =
      info.platform === "macos"
        ? macos.readAvailableMemory()
        : info.platform === "linux" && process.env.LOCALCODER_LINUX_MEM_AVAILABLE === "1"
          ? linux.readAvailableMemory()
          : os.freemem();
    const ram_available_gb = availableBytes / 1024 ** 3;
    const memory_budget_gb = Math.max(0, ram_available_gb - info.os_reserve_gb - SAFETY_MARGIN_GB);

    const thermal = mod.readThermal();
    const battery = mod.readBattery();

    const profile: HardwareProfile = {
      ram_total_gb: round2(info.ram_total_gb),
      ram_available_gb: round2(ram_available_gb),
      memory_budget_gb: round2(memory_budget_gb),
      ram_pressure: pressureFrom(memory_budget_gb),
      cpu: info.cpu,
      gpu: info.gpu,
      battery,
      thermal_state: thermal.state,
      thermal_confidence: thermal.confidence,
      timestamp: new Date().toISOString(),
    };

    this.lastProfile = profile;
    this.lastSampleAt = now;
    return profile;
  }

  onChange(cb: (p: HardwareProfile) => void): () => void {
    this.listeners.push(cb);
    if (!this.timer) {
      this.timer = setInterval(async () => {
        const p = await this.sample({ fresh: true });
        for (const l of this.listeners) l(p);
      }, SAMPLE_INTERVAL_MS);
      // Don't hold the process open just for polling.
      this.timer.unref?.();
    }
    return () => {
      this.listeners = this.listeners.filter((l) => l !== cb);
      if (this.listeners.length === 0 && this.timer) {
        clearInterval(this.timer);
        this.timer = null;
      }
    };
  }
}

function round2(n: number): number {
  return Math.round(n * 100) / 100;
}
