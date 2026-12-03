// Pine fill(): a band between two value series, drawn as a series primitive
// behind the plots. Consecutive bars with the same color become one polygon;
// NaN or an empty color breaks the band.

import type {
  IChartApi,
  IPrimitivePaneRenderer,
  IPrimitivePaneView,
  ISeriesApi,
  ISeriesPrimitive,
  SeriesAttachedParameter,
  SeriesType,
  Time,
  UTCTimestamp,
} from "lightweight-charts";
import type { Fill } from "./indicator";

type Target = Parameters<IPrimitivePaneRenderer["draw"]>[0];
interface Pt {
  x: number;
  a: number;
  b: number;
}

export class FillPrimitive implements ISeriesPrimitive<Time> {
  private points: Fill["points"] = [];
  private chart?: IChartApi;
  private series?: ISeriesApi<SeriesType>;
  private requestUpdate?: () => void;
  private readonly view: IPrimitivePaneView = {
    zOrder: () => "bottom",
    renderer: () => ({ draw: (target) => this.draw(target) }),
  };

  attached({ chart, series, requestUpdate }: SeriesAttachedParameter<Time>) {
    this.chart = chart;
    this.series = series;
    this.requestUpdate = requestUpdate;
  }

  detached() {
    this.chart = this.series = this.requestUpdate = undefined;
  }

  setPoints(points: Fill["points"]) {
    this.points = points;
    this.requestUpdate?.();
  }

  paneViews() {
    return [this.view];
  }

  private draw(target: Target) {
    const { chart, series } = this;
    if (!chart || !series) return;
    const ts = chart.timeScale();
    target.useMediaCoordinateSpace(({ context: ctx, mediaSize }) => {
      let run: Pt[] = [];
      let color = "";
      const flush = () => {
        if (run.length > 1) {
          ctx.fillStyle = color;
          ctx.beginPath();
          ctx.moveTo(run[0].x, run[0].a);
          for (const p of run) ctx.lineTo(p.x, p.a);
          for (let i = run.length - 1; i >= 0; i--) ctx.lineTo(run[i].x, run[i].b);
          ctx.closePath();
          ctx.fill();
        }
        run = [];
      };
      for (const pt of this.points) {
        const x = ts.timeToCoordinate(pt.time as UTCTimestamp);
        const a = Number.isNaN(pt.a) ? null : series.priceToCoordinate(pt.a);
        const b = Number.isNaN(pt.b) ? null : series.priceToCoordinate(pt.b);
        if (x === null || a === null || b === null || !pt.color) {
          flush();
          continue;
        }
        // Off-screen left: keep only the last point so the band enters from the edge.
        if (x < 0) run = [];
        if (pt.color !== color) {
          // The new color starts where the previous run ended, leaving no seam.
          const last = run[run.length - 1];
          flush();
          color = pt.color;
          if (last) run.push(last);
        }
        run.push({ x, a, b });
        if (x > mediaSize.width) break;
      }
      flush();
    });
  }
}
