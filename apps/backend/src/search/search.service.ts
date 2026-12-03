import { DatabaseError, type Pool } from "pg";
import { ApiError } from "../errors";

export interface SearchMedicinesInput {
  query: string;
  lat?: number;
  lng?: number;
  radius_m: number;
  wilaya?: string;
  commune?: string;
  in_stock: boolean;
  on_duty: boolean;
  chifa?: boolean;
  prescription_only?: boolean;
  allow_equivalents: boolean;
  user_id?: string;
  limit: number;
  offset: number;
}

export interface MatchedMedicine {
  id: string;
  commercial_name: string;
  generic_dci_name: string;
  dosage_form: string | null;
  strength: string | null;
  chifa_reimbursable: boolean;
  is_prescription_only: boolean;
  similarity_score: number;
}

export interface SearchResultItem {
  medicine_id: string;
  commercial_name: string;
  generic_dci_name: string;
  dosage_form: string | null;
  strength: string | null;
  chifa_reimbursable: boolean;
  is_prescription_only: boolean;
  is_equivalent: boolean;
  equivalent_to_medicine_id: string | null;
  pharmacy_id: string;
  pharmacy_name: string;
  wilaya: string;
  commune: string;
  address: string;
  phone: string | null;
  location: { lat: number; lng: number } | null;
  distance_meters: number | null;
  total_available: number;
  min_price_dzd: number | null;
  max_price_dzd: number | null;
  nearest_expiry: string | null;
  stock_status: "in_stock" | "low_stock" | "out_of_stock";
  batch_count: number;
  rating_avg: number | null;
  is_on_duty_now: boolean;
  is_pro_active: boolean;
}

export interface SearchMedicinesResponse {
  query: string;
  matched_medicines: MatchedMedicine[];
  used_equivalents: boolean;
  results: SearchResultItem[];
  total_count: number;
}

export interface LogSearchInput {
  raw_query: string;
  wilaya?: string | null;
  medicine_id?: string | null;
  lat?: number;
  lng?: number;
  results_count: number;
  found_in_stock: boolean;
  user_id?: string | null;
}

export interface LoggedSearchRow {
  id: number;
  searched_at: string;
}

/**
 * Public patient medicine search (pg_trgm + PostGIS + generic fallback)
 * and search telemetry logging into search_logs.
 */
export class SearchService {
  constructor(private readonly pool: Pool) {}

  async search(input: SearchMedicinesInput): Promise<SearchMedicinesResponse> {
    const trimmedQuery = input.query.trim();
    const hasGeo = typeof input.lat === "number" && typeof input.lng === "number";

    // Step 1: pg_trgm similarity + substring match on medicines
    const medRes = await this.pool.query(
      `SELECT
         id,
         commercial_name,
         generic_dci_name,
         dosage_form,
         strength,
         chifa_reimbursable,
         is_prescription_only,
         GREATEST(
           similarity(commercial_name, $1),
           similarity(generic_dci_name, $1)
         ) AS sim
       FROM medicines
       WHERE commercial_name % $1
          OR generic_dci_name % $1
          OR commercial_name ILIKE ('%' || $1 || '%')
          OR generic_dci_name ILIKE ('%' || $1 || '%')
       ORDER BY sim DESC, commercial_name ASC
       LIMIT 10`,
      [trimmedQuery],
    );

    const matchedMedicines: MatchedMedicine[] = medRes.rows.map((r) => ({
      id: r.id,
      commercial_name: r.commercial_name,
      generic_dci_name: r.generic_dci_name,
      dosage_form: r.dosage_form,
      strength: r.strength,
      chifa_reimbursable: Boolean(r.chifa_reimbursable),
      is_prescription_only: Boolean(r.is_prescription_only),
      similarity_score: parseFloat(r.sim) || 0,
    }));

    const primaryMedicineIds = matchedMedicines.map((m) => m.id);

    // Step 2: Availability + PostGIS proximity for primary matches
    let results: SearchResultItem[] = [];
    let usedEquivalents = false;

    if (primaryMedicineIds.length > 0) {
      results = await this.queryAvailability(primaryMedicineIds, input, hasGeo, false);
    }

    // Step 3: Exact generic fallback if no in-stock results found
    const hasAnyInStock = results.some((r) => r.stock_status !== "out_of_stock" && r.total_available > 0);
    if (!hasAnyInStock && input.allow_equivalents && primaryMedicineIds.length > 0) {
      const equivRes = await this.pool.query<{ medicine_id: string; equivalent_id: string }>(
        `SELECT DISTINCT me.medicine_id, me.equivalent_id
         FROM medicine_equivalents me
         WHERE me.medicine_id = ANY($1)
           AND me.equivalence_type = 'exact_generic'
         LIMIT 20`,
        [primaryMedicineIds],
      );

      if (equivRes.rows.length > 0) {
        const parentMap = new Map<string, string>();
        const equivIds: string[] = [];
        for (const row of equivRes.rows) {
          equivIds.push(row.equivalent_id);
          parentMap.set(row.equivalent_id, row.medicine_id);
        }

        const equivResults = await this.queryAvailability(equivIds, input, hasGeo, true, parentMap);
        if (equivResults.length > 0) {
          results = equivResults;
          usedEquivalents = true;
        }
      }
    }

    // Step 4: Record telemetry in search_logs (failures are non-fatal)
    const primaryMedId = primaryMedicineIds[0] ?? null;
    const foundInStock = results.some((r) => r.stock_status !== "out_of_stock" && r.total_available > 0);
    await this.insertSearchLogSafe({
      user_id: input.user_id ?? null,
      medicine_id: primaryMedId,
      raw_query: trimmedQuery,
      wilaya: input.wilaya ?? null,
      lat: hasGeo ? input.lat : undefined,
      lng: hasGeo ? input.lng : undefined,
      results_count: results.length,
      found_in_stock: foundInStock,
    });

    return {
      query: input.query,
      matched_medicines: matchedMedicines,
      used_equivalents: usedEquivalents,
      results,
      total_count: results.length,
    };
  }

  async logSearch(entry: LogSearchInput): Promise<LoggedSearchRow> {
    const hasGeo = typeof entry.lat === "number" && typeof entry.lng === "number";
    try {
      const { rows } = await this.pool.query<{ id: string; searched_at: string }>(
        `INSERT INTO search_logs (
           user_id, medicine_id, raw_query, wilaya, search_point, results_count, found_in_stock
         )
         VALUES (
           $1, $2, $3, $4,
           CASE
             WHEN $5::float IS NOT NULL AND $6::float IS NOT NULL
             THEN ST_SetSRID(ST_MakePoint($5, $6), 4326)::geography
             ELSE NULL
           END,
           $7, $8
         )
         RETURNING id, searched_at`,
        [
          entry.user_id ?? null,
          entry.medicine_id ?? null,
          entry.raw_query.trim(),
          entry.wilaya ?? null,
          hasGeo ? entry.lng : null,
          hasGeo ? entry.lat : null,
          entry.results_count,
          entry.found_in_stock,
        ],
      );
      return {
        id: Number(rows[0].id),
        searched_at: rows[0].searched_at,
      };
    } catch (err) {
      if (err instanceof DatabaseError && err.code === "23503") {
        throw new ApiError(404, "not_found", "Referenced medicine or user not found");
      }
      throw err;
    }
  }

  private async queryAvailability(
    targetMedIds: string[],
    input: SearchMedicinesInput,
    hasGeo: boolean,
    isEquiv: boolean,
    parentMedIdMap?: Map<string, string>,
  ): Promise<SearchResultItem[]> {
    if (targetMedIds.length === 0) return [];

    const conditions: string[] = ["a.medicine_id = ANY($1)"];
    const params: unknown[] = [targetMedIds];
    let paramIdx = 2;

    if (input.in_stock) {
      conditions.push(`a.stock_status != 'out_of_stock'`);
      conditions.push(`a.total_available > 0`);
    }

    if (input.chifa !== undefined) {
      conditions.push(`m.chifa_reimbursable = $${paramIdx++}`);
      params.push(input.chifa);
    }

    if (input.prescription_only !== undefined) {
      conditions.push(`m.is_prescription_only = $${paramIdx++}`);
      params.push(input.prescription_only);
    }

    if (input.wilaya) {
      conditions.push(`p.wilaya ILIKE $${paramIdx++}`);
      params.push(input.wilaya);
    }

    if (input.commune) {
      conditions.push(`p.commune ILIKE $${paramIdx++}`);
      params.push(input.commune);
    }

    if (input.on_duty) {
      conditions.push(`p.is_on_duty_now = true`);
    }

    let geoSelect = "NULL::numeric AS distance_meters,";
    let geoOrder = "";

    if (hasGeo) {
      const lonParam = paramIdx++;
      const latParam = paramIdx++;
      const radiusParam = paramIdx++;
      params.push(input.lng, input.lat, input.radius_m);

      conditions.push(
        `ST_DWithin(p.location, ST_SetSRID(ST_MakePoint($${lonParam}, $${latParam}), 4326)::geography, $${radiusParam})`,
      );
      geoSelect = `ROUND(ST_Distance(p.location, ST_SetSRID(ST_MakePoint($${lonParam}, $${latParam}), 4326)::geography)::numeric, 1) AS distance_meters,`;
      geoOrder = "distance_meters ASC NULLS LAST,";
    }

    const whereClause = `WHERE ${conditions.join(" AND ")}`;

    const sql = `
      SELECT
        a.medicine_id,
        a.commercial_name,
        a.generic_dci_name,
        a.dosage_form,
        a.strength,
        m.chifa_reimbursable,
        m.is_prescription_only,
        a.pharmacy_id,
        p.name AS pharmacy_name,
        p.wilaya,
        p.commune,
        p.address,
        p.phone,
        CASE
          WHEN p.location IS NOT NULL THEN
            json_build_object(
              'lat', ST_Y(p.location::geometry),
              'lng', ST_X(p.location::geometry)
            )
          ELSE NULL
        END AS location_coords,
        ${geoSelect}
        a.total_available,
        a.min_price_dzd::float8 AS min_price_dzd,
        a.max_price_dzd::float8 AS max_price_dzd,
        to_char(a.nearest_expiry, 'YYYY-MM-DD') AS nearest_expiry,
        a.stock_status,
        a.batch_count,
        p.rating_avg::float8 AS rating_avg,
        p.is_pro_active,
        p.is_on_duty_now
      FROM v_pharmacy_medicine_availability a
      JOIN medicines m ON m.id = a.medicine_id
      JOIN v_pharmacy_directory p ON p.id = a.pharmacy_id
      ${whereClause}
      ORDER BY
        ${geoOrder}
        p.rating_avg DESC NULLS LAST,
        a.total_available DESC
      LIMIT $${paramIdx++} OFFSET $${paramIdx++}
    `;

    params.push(input.limit, input.offset);

    const { rows } = await this.pool.query(sql, params);

    return rows.map((r) => ({
      medicine_id: r.medicine_id,
      commercial_name: r.commercial_name,
      generic_dci_name: r.generic_dci_name,
      dosage_form: r.dosage_form,
      strength: r.strength,
      chifa_reimbursable: Boolean(r.chifa_reimbursable),
      is_prescription_only: Boolean(r.is_prescription_only),
      is_equivalent: isEquiv,
      equivalent_to_medicine_id: parentMedIdMap?.get(r.medicine_id) ?? null,
      pharmacy_id: r.pharmacy_id,
      pharmacy_name: r.pharmacy_name,
      wilaya: r.wilaya,
      commune: r.commune,
      address: r.address,
      phone: r.phone,
      location: r.location_coords,
      distance_meters: r.distance_meters != null ? parseFloat(r.distance_meters) : null,
      total_available: parseInt(r.total_available, 10) || 0,
      min_price_dzd: r.min_price_dzd != null ? Number(r.min_price_dzd) : null,
      max_price_dzd: r.max_price_dzd != null ? Number(r.max_price_dzd) : null,
      nearest_expiry: r.nearest_expiry ?? null,
      stock_status: r.stock_status,
      batch_count: parseInt(r.batch_count, 10) || 0,
      rating_avg: r.rating_avg != null ? Number(r.rating_avg) : null,
      is_on_duty_now: Boolean(r.is_on_duty_now),
      is_pro_active: Boolean(r.is_pro_active),
    }));
  }

  private async insertSearchLogSafe(entry: LogSearchInput): Promise<void> {
    try {
      await this.logSearch(entry);
    } catch {
      // Telemetry failures must never fail the patient's search.
    }
  }
}
