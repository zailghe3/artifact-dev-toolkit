"use client";

import { useId, useState } from "react";
import type { Visual } from "../adt-runtime/src/workflow-presentation-contract";

type Cell = string | number | boolean | null;
const palette = ["#0284c7", "#c2410c", "#6d28d9", "#15803d", "#be185d", "#b45309", "#0f766e", "#475569"];
const cellText = (cell: Cell) => cell === null ? "—" : String(cell);

function DataTable({ columns, rows }: { columns: string[]; rows: Cell[][] }) {
  const [sort, setSort] = useState<{ index: number; direction: 1 | -1 }>();
  const ordered = sort ? [...rows].sort((a, b) => {
    const left = a[sort.index];
    const right = b[sort.index];
    return sort.direction * (typeof left === "number" && typeof right === "number" ? left - right : cellText(left).localeCompare(cellText(right)));
  }) : rows;
  return <div className="overflow-x-auto rounded-md border border-border" aria-label="Data table" tabIndex={0}>
    <table className="w-full text-left text-sm">
      <thead className="bg-muted"><tr>{columns.map((column, index) => <th key={index} scope="col" className="px-2 py-1"
        aria-sort={sort?.index === index ? sort.direction === 1 ? "ascending" : "descending" : undefined}>
        <button type="button" className="font-semibold underline-offset-2 hover:underline"
          onClick={() => setSort({ index, direction: sort?.index === index && sort.direction === 1 ? -1 : 1 })}>{column}</button>
      </th>)}</tr></thead>
      <tbody>{ordered.map((row, index) => <tr key={index} className="border-t border-border">
        {row.map((cell, i) => <td key={i} className="px-2 py-1">{cellText(cell)}</td>)}
      </tr>)}</tbody>
    </table>
    {!rows.length && <p className="p-2 text-sm text-muted-foreground">No rows.</p>}
  </div>;
}

function CartesianChart({ value }: { value: Extract<Visual, { kind: "bar" | "line" }> }) {
  const [hidden, setHidden] = useState<number[]>([]);
  const selected = value.series.map((series, index) => ({ ...series, color: palette[index] })).filter((_, index) => !hidden.includes(index));
  const values = selected.flatMap(series => series.values);
  const low = Math.min(0, ...values);
  const high = Math.max(0, ...values);
  const height = 170;
  const y = (n: number) => 12 + height * (high - n) / (high - low || 1);
  const step = 540 / Math.max(1, value.labels.length);
  const x = (i: number) => 45 + step * (i + 0.5);
  const zero = y(0);
  return <div className="space-y-2">
    <div className="flex flex-wrap gap-x-3 gap-y-1 text-xs">{value.series.map((series, index) =>
      <label key={index} className="flex items-center gap-1.5">
        <input type="checkbox" style={{ accentColor: palette[index] }} checked={!hidden.includes(index)}
          onChange={event => setHidden(previous => event.target.checked ? previous.filter(item => item !== index) : [...previous, index])} />
        {series.label}
      </label>)}</div>
    {values.length ? <svg viewBox="0 0 600 205" className="w-full overflow-visible" role="img" aria-label={value.title ?? `${value.kind} chart`}>
      <path d={`M45 ${zero} H585`} stroke="currentColor" strokeOpacity=".35" />
      <text x="2" y="18" fill="currentColor" fontSize="11">{high}</text>
      <text x="2" y="182" fill="currentColor" fontSize="11">{low}</text>
      {selected.map((series, j) => value.kind === "line" ? <g key={j}>
        <polyline fill="none" stroke={series.color} strokeWidth="2.5"
          points={series.values.map((n, i) => `${x(i)},${y(n)}`).join(" ")} />
        {series.values.map((n, i) => <circle key={i} cx={x(i)} cy={y(n)} r="3" fill={series.color}>
          <title>{value.labels[i]} · {series.label} · {n}</title>
        </circle>)}
      </g> : <g key={j}>{series.values.map((n, i) => {
        const band = step * 0.85 / Math.max(1, selected.length);
        return <rect key={i} x={x(i) - step * 0.425 + band * j} y={Math.min(zero, y(n))}
          width={Math.max(0.5, band - 0.6)} height={Math.max(1, Math.abs(zero - y(n)))} fill={series.color}>
          <title>{value.labels[i]} · {series.label} · {n}</title>
        </rect>;
      })}</g>)}
      {value.labels.length <= 12 && value.labels.map((label, index) =>
        <text x={x(index)} y="201" fill="currentColor" textAnchor="middle" fontSize="10" key={index}>{label.slice(0, 12)}</text>)}
    </svg> : <p className="text-sm text-muted-foreground">No values to display.</p>}
    <details><summary className="cursor-pointer text-sm">Chart data</summary>
      <DataTable columns={["Label", ...selected.map(series => series.label)]}
        rows={value.labels.map((label, index) => [label, ...selected.map(series => series.values[index])])} />
    </details>
  </div>;
}

function Relationships({ value }: { value: Extract<Visual, { kind: "flowchart" }> }) {
  const marker = useId();
  const positions = new Map(value.nodes.map((node, index) => [node.id,
    { x: 92 + (index % 3) * 186, y: 26 + Math.floor(index / 3) * 72 }]));
  if (!value.nodes.length) return <p className="text-sm text-muted-foreground">No nodes.</p>;
  return <>
    <svg viewBox={`0 0 560 ${Math.ceil(value.nodes.length / 3) * 72}`} role="img"
      aria-label={value.title ?? "Workflow diagram"} className="w-full">
      <defs><marker id={marker} orient="auto" markerWidth="7" markerHeight="7" refX="6" refY="3">
        <path d="M0,0 L7,3 L0,6 Z" fill="currentColor" />
      </marker></defs>
      {value.edges.map((edge, index) => {
        const a = positions.get(edge.from)!;
        const b = positions.get(edge.to)!;
        const end = a.y === b.y ? { x: b.x + (a.x < b.x ? -76 : 76), y: b.y }
          : { x: b.x, y: b.y + (a.y < b.y ? -15 : 15) };
        const path = edge.from === edge.to ? `M${a.x} ${a.y + 10} q80 26 46 3` : `M${a.x} ${a.y} L${end.x} ${end.y}`;
        return <path key={index} d={path} stroke="currentColor" strokeOpacity=".65" fill="none" markerEnd={`url(#${marker})`}>
          <title>{edge.label ?? `${edge.from} to ${edge.to}`}</title>
        </path>;
      })}
      {value.nodes.map(node => {
        const { x, y } = positions.get(node.id)!;
        return <g key={node.id}><title>{node.label}</title>
          <rect x={x - 72} y={y - 14} width="144" height="28" rx="6" className="fill-card stroke-border" />
          <text x={x} y={y + 4} textAnchor="middle" fontSize="11" fill="currentColor">{node.label.slice(0, 22)}</text>
        </g>;
      })}
    </svg>
    <details><summary className="cursor-pointer text-sm">Relationships</summary>
      <ul className="space-y-1 text-sm">{value.edges.map((edge, index) => <li key={index}>
        {value.nodes.find(node => node.id === edge.from)?.label} → {value.nodes.find(node => node.id === edge.to)?.label}
        {edge.label && ` · ${edge.label}`}
      </li>)}</ul>
    </details>
  </>;
}

function VisualContent({ value }: { value: Visual }) {
  switch (value.kind) {
    case "table":
      return <DataTable columns={value.columns} rows={value.rows} />;
    case "bar":
    case "line":
      return <CartesianChart value={value} />;
    case "comparison":
      return value.cards.length ? <div className="grid gap-2 sm:grid-cols-2">{value.cards.map((card, index) =>
        <article key={index} className="rounded-md border border-border p-3 text-sm">
          <h5 className="font-semibold">{card.title}</h5><p>{card.summary}</p>
          {card.details && <details><summary className="cursor-pointer">Details</summary><p>{card.details}</p></details>}
        </article>)}</div> : <p className="text-sm text-muted-foreground">No comparisons.</p>;
    case "metrics":
      return value.metrics.length ? <dl className="grid gap-2 sm:grid-cols-3">{value.metrics.map((item, index) =>
        <div key={index} className="rounded-md border border-border p-3">
          <dt className="text-sm text-muted-foreground">{item.label}</dt>
          <dd className="text-lg font-semibold">{item.value}{item.unit && ` ${item.unit}`}
            {item.trend && <span className="ml-2 text-sm font-normal">{item.trend === "up" ? "↑ Up" : item.trend === "down" ? "↓ Down" : "Steady"}</span>}</dd>
          {item.detail && <dd className="text-sm">{item.detail}</dd>}
        </div>)}</dl> : <p className="text-sm text-muted-foreground">No metrics.</p>;
    case "timeline":
      return value.events.length ? <ol className="space-y-3 border-l border-border pl-4 text-sm">{value.events.map((event, index) =>
        <li key={index}><span className="text-muted-foreground">{event.when}</span>
          <h5 className="font-semibold">{event.title}</h5>{event.detail && <p>{event.detail}</p>}</li>)}</ol> :
        <p className="text-sm text-muted-foreground">No timeline events.</p>;
    case "flowchart":
      return <Relationships value={value} />;
    case "pie": {
      const total = value.slices.reduce((sum, slice) => sum + slice.value, 0);
      const slices = value.slices.map((slice, index) => {
        const from = value.slices.slice(0, index).reduce((sum, item) => sum + item.value, 0);
        return { ...slice, from: from / total * 100, to: (from + slice.value) / total * 100, color: palette[index % palette.length] };
      });
      return total > 0 ? <div className="flex flex-wrap items-center gap-4">
        <div className="size-40 rounded-full" role="img" aria-label={value.title ?? "Pie chart"} style={{
          background: `conic-gradient(${slices.flatMap(slice => [`${slice.color} ${slice.from}%`, `${slice.color} ${slice.to}%`]).join(",")})`,
        }} />
        <ul className="space-y-1 text-sm">{slices.map((slice, index) => <li key={index}>
          <span className="mr-2 inline-block size-3 rounded-sm" style={{ background: slice.color }} />{slice.label} · {slice.value}
        </li>)}</ul>
      </div> : <p className="text-sm text-muted-foreground">No positive chart values.</p>;
    }
  }
}

export function WorkflowVisual({ value }: { value: Visual }) {
  return <figure className="min-w-0 space-y-2">
    {value.title && <figcaption className="text-sm font-semibold">{value.title}</figcaption>}
    <VisualContent value={value} />
  </figure>;
}
