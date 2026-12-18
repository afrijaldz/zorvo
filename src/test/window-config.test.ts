import { describe, it, expect } from "vitest";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";

describe("window sizes", () => {
  it("the main window cannot shrink below 640 × 560", () => {
    const config = JSON.parse(readFileSync(resolve(__dirname, "../../src-tauri/tauri.conf.json"), "utf8"));
    const main = config.app.windows.find((window: { label: string }) => window.label === "main");
    expect(main).toMatchObject({ minWidth: 640, minHeight: 560 });
  });

  it("puts each window's traffic lights on its own 48px header's center line", () => {
    const config = JSON.parse(readFileSync(resolve(__dirname, "../../src-tauri/tauri.conf.json"), "utf8"));
    const main = config.app.windows.find((window: { label: string }) => window.label === "main");
    const rust = readFileSync(resolve(__dirname, "../../src-tauri/src/windows.rs"), "utf8");
    const position = (name: string) => {
      const match = rust.match(new RegExp(`${name}: \\(f64, f64\\) = \\(([\\d.]+), ([\\d.]+)\\)`));
      expect(match, `${name} must be declared`).not.toBeNull();
      return [Number(match![1]), Number(match![2])];
    };

    // The main window's headers are flush with its top, so their center is 24px and AppKit leaves
    // the light's center 2px above the configured y.
    expect(position("MAIN_TRAFFIC_LIGHT_POSITION")).toEqual([main.trafficLightPosition.x, main.trafficLightPosition.y]);
    expect(main.trafficLightPosition.x).toBe(20);
    expect(main.trafficLightPosition.y - 2).toBe(24);

    // A popout's top bar sits 9px down inside its sheet, so its center is 33px.
    expect(position("POPOUT_TRAFFIC_LIGHT_POSITION")).toEqual([20, 35]);
    expect(rust).toContain(".traffic_light_position(");
  });
});
