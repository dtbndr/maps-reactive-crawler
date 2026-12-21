import {
  projectV2Checkpoint,
  type ExportProjection,
  type OperatorDedupedExport,
  type OperatorExport,
  type OperatorOccurrence,
  type ProviderPlaceIdGroup,
} from './operator-v2-projection-internal.js';
import type { OperatorStatus } from './operator-status.js';

export type ExportSummary = {
  version: 2;
  type: 'export_summary';
  format: 'jsonl' | 'csv';
  projection: ExportProjection;
  status: {
    state: OperatorStatus['state'];
    headline: string;
    conditions: string[];
    discoveryGapCount: number;
    discoveryExhausted: boolean;
    enrichment: OperatorStatus['enrichment'];
    harvest: OperatorStatus['harvest'];
  };
};

export type FormattedExport = {
  format: 'jsonl' | 'csv';
  content: string;
  summary: ExportSummary;
};

type FlatObservationRow = OperatorOccurrence & { verifiedCanonicalKey: string | null };

const NON_DEDUPED_CSV_HEADER = 'candidateId,name,latitude,longitude,classification,address,url,category,rating,reviewsCount,phoneNumber,website,permanentlyClosed,temporarilyClosed,isClaimed,allCategories,cid,reservationLink,description,servicesProvided,websiteStatus,websiteEvidenceSource,verifiedWebsite,httpStatus,httpReason,websiteCheckedAt,harvestStatus,harvestedPagesCount,harvestedEmails,harvestedPhones,harvestedSocials,harvestedTechSignals,harvestedAt,sourceCell,workId,attemptId,observationId,occurrence,verifiedCanonicalKey';
const DEDUPED_CSV_HEADER = 'grouping,verifiedIdentity,providerPlaceId,name,latitude,longitude,classification,address,url,category,rating,reviewsCount,phoneNumber,website,permanentlyClosed,temporarilyClosed,isClaimed,allCategories,cid,reservationLink,description,servicesProvided,websiteStatus,websiteEvidenceSource,verifiedWebsite,httpStatus,httpReason,websiteCheckedAt,harvestStatus,harvestedPagesCount,harvestedEmails,harvestedPhones,harvestedSocials,harvestedTechSignals,harvestedAt,observationCount,sourceCells,observationIds';

const lexical = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);

function formatCategoriesCsv(categories: string[] | null): string | null {
  return categories === null ? null : categories.join(';');
}

function formatServicesCsv(services: unknown[] | null): string | null {
  if (services === null) return null;
  return services.every((item): item is string => typeof item === 'string')
    ? services.join(';')
    : JSON.stringify(services);
}

function csvCell(value: string | number | boolean | null): string {
  if (value === null) return '';
  const text = String(value);
  return /[",\n\r]/.test(text) ? `"${text.replaceAll('"', '""')}"` : text;
}

function csvLine(cells: (string | number | boolean | null)[]): string {
  return cells.map(csvCell).join(',');
}

function buildExportSummary(
  format: 'jsonl' | 'csv',
  status: OperatorStatus,
  projection: ExportProjection,
): ExportSummary {
  const discoveryGapCount = status.discoveryGaps.filter(
    gap => gap.status !== 'resolved' && gap.status !== 'skipped',
  ).length;
  return {
    version: 2,
    type: 'export_summary',
    format,
    projection,
    status: {
      state: status.state,
      headline: status.headline,
      conditions: status.conditions,
      discoveryGapCount,
      discoveryExhausted: status.frontier.discoveryExhausted,
      enrichment: status.enrichment,
      harvest: status.harvest,
    },
  };
}

function flattenObservations(exported: OperatorExport): FlatObservationRow[] {
  const rows: FlatObservationRow[] = [];
  for (const place of exported.verifiedPlaces) {
    for (const observation of place.observations) {
      rows.push({ ...observation, verifiedCanonicalKey: place.canonicalKey });
    }
  }
  for (const observation of exported.unverifiedObservations) {
    rows.push({ ...observation, verifiedCanonicalKey: null });
  }
  return rows.sort((a, b) => lexical(a.observationId, b.observationId));
}

function formatNonDeduped(format: 'jsonl' | 'csv', exported: OperatorExport): FormattedExport {
  const rows = flattenObservations(exported);
  const content = format === 'jsonl'
    ? (rows.length === 0 ? '' : `${rows.map(row => JSON.stringify(row)).join('\n')}\n`)
    : `${[
      NON_DEDUPED_CSV_HEADER,
      ...rows.map(row => csvLine([
        row.candidateId,
        row.name,
        row.coordinate?.latitude ?? null,
        row.coordinate?.longitude ?? null,
        row.classification,
        row.address,
        row.url,
        row.category,
        row.rating,
        row.reviewsCount,
        row.phoneNumber,
        row.website,
        row.permanentlyClosed,
        row.temporarilyClosed,
        row.isClaimed,
        formatCategoriesCsv(row.allCategories),
        row.cid,
        row.reservationLink,
        row.description,
        formatServicesCsv(row.servicesProvided),
        row.websiteStatus,
        row.websiteEvidenceSource,
        row.verifiedWebsite,
        row.httpStatus,
        row.httpReason,
        row.websiteCheckedAt,
        row.harvestStatus,
        row.harvestedPagesCount,
        formatCategoriesCsv(row.harvestedEmails),
        formatCategoriesCsv(row.harvestedPhones),
        formatCategoriesCsv(row.harvestedSocials),
        formatCategoriesCsv(row.harvestedTechSignals),
        row.harvestedAt,
        row.sourceCell,
        row.workId,
        row.attemptId,
        row.observationId,
        row.occurrence,
        row.verifiedCanonicalKey,
      ])),
    ].join('\n')}\n`;
  return {
    format,
    content,
    summary: buildExportSummary(format, exported.status, exported.projection),
  };
}

function formatDeduped(format: 'jsonl' | 'csv', exported: OperatorDedupedExport): FormattedExport {
  const groups: ProviderPlaceIdGroup[] = [...exported.providerPlaceIdGroups].sort(
    (a, b) => lexical(a.providerPlaceId, b.providerPlaceId),
  );
  const content = format === 'jsonl'
    ? (groups.length === 0
      ? ''
      : `${groups.map(({ observations: _observations, ...flat }) => JSON.stringify(flat)).join('\n')}\n`)
    : `${[
      DEDUPED_CSV_HEADER,
      ...groups.map(group => csvLine([
        group.grouping,
        group.verifiedIdentity,
        group.providerPlaceId,
        group.name,
        group.coordinate?.latitude ?? null,
        group.coordinate?.longitude ?? null,
        group.classification,
        group.address,
        group.url,
        group.category,
        group.rating,
        group.reviewsCount,
        group.phoneNumber,
        group.website,
        group.permanentlyClosed,
        group.temporarilyClosed,
        group.isClaimed,
        formatCategoriesCsv(group.allCategories),
        group.cid,
        group.reservationLink,
        group.description,
        formatServicesCsv(group.servicesProvided),
        group.websiteStatus,
        group.websiteEvidenceSource,
        group.verifiedWebsite,
        group.httpStatus,
        group.httpReason,
        group.websiteCheckedAt,
        group.harvestStatus,
        group.harvestedPagesCount,
        formatCategoriesCsv(group.harvestedEmails),
        formatCategoriesCsv(group.harvestedPhones),
        formatCategoriesCsv(group.harvestedSocials),
        formatCategoriesCsv(group.harvestedTechSignals),
        group.harvestedAt,
        group.observationCount,
        group.sourceCells.join(';'),
        group.observationIds.join(';'),
      ])),
    ].join('\n')}\n`;
  return {
    format,
    content,
    summary: buildExportSummary(format, exported.status, exported.projection),
  };
}

export function formatExport(options: {
  checkpoint: string;
  format: 'jsonl' | 'csv';
  insideOnly?: boolean;
  dedupe?: boolean;
}): FormattedExport {
  if (options.dedupe === true) {
    const projected = projectV2Checkpoint({
      checkpoint: options.checkpoint,
      ...(options.insideOnly !== undefined ? { insideOnly: options.insideOnly } : {}),
      dedupe: true,
    });
    return formatDeduped(options.format, projected);
  }
  const projected = projectV2Checkpoint({
    checkpoint: options.checkpoint,
    ...(options.insideOnly !== undefined ? { insideOnly: options.insideOnly } : {}),
    dedupe: false,
  });
  return formatNonDeduped(options.format, projected);
}
