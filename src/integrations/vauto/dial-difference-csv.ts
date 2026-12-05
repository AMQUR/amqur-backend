import { parse } from 'csv-parse/sync';
import { VehicleNormalizer } from '../../inventory-feed/normalizer/vehicle.normalizer';
import type { DialDifferenceCondition } from './dial-difference-feed-map';

const requiredHeaders = [
  'DealerId',
  'VIN',
  'Year',
  'Make',
  'Model',
  'Stock #',
  'New/Used',
];

export function parseDialDifferenceCsv(body: Buffer) {
  const text = new TextDecoder('utf-8', { fatal: true }).decode(body);
  return parse(text, {
    skip_empty_lines: true,
    max_record_size: 256 * 1024,
    columns: (columns: string[]) => {
      const names = columns.map((column) => column.trim());
      if (
        new Set(names.map((name) => name.toLowerCase())).size !== names.length
      ) {
        throw new Error('duplicate_csv_header');
      }
      if (requiredHeaders.some((header) => !names.includes(header))) {
        throw new Error('missing_required_csv_header');
      }
      return names;
    },
  }) as Array<Record<string, string>>;
}

export function normalizeDialDifferenceCsv(
  row: Record<string, string>,
  condition: DialDifferenceCondition,
) {
  const code = row['New/Used']?.trim().toUpperCase();
  if (code !== (condition === 'new' ? 'N' : 'U')) return null;
  const stock = row['Stock #']?.trim();
  if (!stock) return null;
  const normalized = VehicleNormalizer.normalize({
    ...row,
    stock,
    trim: row.Series || row['Series Detail'],
    bodyType: row.Body,
    drivetrain: row['Drivetrain Desc'],
    fuelType: row['Fuel Type'] || row.Fuel,
    color: row.Colour,
  });
  if (!normalized) return null;
  return {
    ...normalized,
    // Vendor definitions and image rights are pending business acceptance.
    price: undefined,
    msrp: undefined,
    photos: undefined,
    interiorColor: row['Interior Color']?.trim() || undefined,
    condition,
  };
}
