// Shapes returned by /api/cfgfiles (backend/app/cfgfiles.py).

export type Problem = { level: 'error' | 'warn' | 'info'; text: string }
export type Counts = {
  create: number; set: number; delete: number; unchanged: number; refused: number
  errors: number; warnings: number; total: number; files?: number; path?: number; noop?: number
}
export type AttrRow = {
  name: string; value: any; live: any
  state: 'new' | 'changed' | 'unset' | 'bad' | 'same' | 'dropped'
  problems?: Problem[]; secret?: boolean; note?: string
}
export type ImpChange = {
  id: string; op: 'create' | 'set' | 'delete' | 'refused'
  status: 'create' | 'set' | 'delete' | 'unchanged' | 'refused'
  dn: string; q: string | null; class: string; file: string; section: number; line: number | null
  also: string[]
  attrs: AttrRow[]; problems: Problem[]; needs: string[]; blocked: boolean; default: boolean
}
export type Section = { name: string; kind: string; line: number | null; note?: string; index: number; changes: string[]; counts: Counts }
export type CfgFile = {
  name: string; kind: string; size: number; status: 'imported' | 'info' | 'skipped' | 'refused'; note: string
  role: string | null; site: string | null; info: Record<string, any> | null; me_names: string[]
  problems: Problem[]; sections: Section[]; counts: Counts
}
export type SiteValue = {
  kind: 'var' | 'nodename' | 'plmn' | 'gnbid' | 'enbid' | 'nrarfcn' | 'earfcn' | 'sector' | 'ip' | 'rdn'
  old: string; label: string | null; where: string[]; count: number
  description?: string | null; suggest?: string; suggest_from?: string
  options?: { value: string; label: string; sub?: string }[]; exists?: boolean; in_dns?: number | null
}
export type Report = {
  id: string; name: string; size: number; kind: string
  node: { name: string; simulation: boolean }
  sites: { id: string; name: string }[]; site: string | null
  files: CfgFile[]; changes: ImpChange[]; counts: Counts
  noops: { dn: string; why: string }[]
  site_values: SiteValue[]
  applied: { kind: string; old: string; new: string }[]
}
export type Sub = { kind: string; old: string; new: string }

export type Preset = { id: string; label: string; about?: string; roots: string[]; count: number | null; unavailable?: string | null }
export type Presets = { node: string; simulation: boolean; presets: Preset[]; index_ts: number | null }
export type ExportSummary = {
  mos: number; create: number; merge_only: number; rpcs: number; classes: Record<string, number>; roots: string[]
  sctp_added: string[]; secrets_left_out: number; defaults_left_out: number
  external_refs: { dn: string; count: number; on_node: boolean }[]; source: string[]
}
export type ExportResult = { filename: string; text: string; size: number; format: string; summary: ExportSummary }

export const subKey = (kind: string, old: string) => `${kind}\u0000${old}`

export const KIND_LABEL: Record<string, string> = {
  var: 'Placeholder', nodename: 'Node name', plmn: 'PLMN (MCC-MNC)', gnbid: 'gNodeB ID', enbid: 'eNodeB ID',
  nrarfcn: 'NR-ARFCN', earfcn: 'EARFCN', sector: 'Sector', ip: 'IP address', rdn: 'Name of a new MO',
}

export const FILE_KIND: Record<string, string> = {
  netconf: 'NETCONF session', config: 'NETCONF <config>', bulkcm: 'Bulk CM', nodeinfo: 'NodeInfo',
  siteinstall: 'Site installation', ciq: 'CIQ sheet', licence: 'Licence key file', zip: 'Archive', other: 'Other',
}
