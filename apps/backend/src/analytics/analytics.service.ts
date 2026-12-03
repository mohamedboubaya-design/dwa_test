import type { Pool } from "pg";

export interface UnmetDemandQuery {
  wilaya?: string;
  medicine_id?: string;
  min_searches: number;
  limit: number;
  offset: number;
}

export interface UnmetDemandRow {
  wilaya: string | null;
  medicine_id: string | null;
  commercial_name: string | null;
  generic_dci_name: string | null;
  search_count: number;
  unique_users: number;
}

export interface WilayaDemandSummaryRow {
  wilaya: string;
  unmet_search_count: number;
  distinct_medicines_count: number;
  affected_users_count: number;
}

export interface DailyDemandTrendRow {
  date: string;
  wilaya: string | null;
  unmet_search_count: number;
  unique_users_count: number;
}

/**
 * Pharmacist unmet demand analytics powered by v_unmet_demand and search_logs.
 */
export class AnalyticsService {
  constructor(private readonly pool: Pool) {}

  async getUnmetDemand(options: UnmetDemandQuery): Promise<UnmetDemandRow[]> {
    const conditions: string[] = ["search_count >= $1"];
    const params: unknown[] = [options.min_searches];
    let paramIdx = 2;

    if (options.wilaya) {
      conditions.push(`wilaya ILIKE $${paramIdx++}`);
      params.push(options.wilaya);
    }

    if (options.medicine_id) {
      conditions.push(`medicine_id = $${paramIdx++}`);
      params.push(options.medicine_id);
    }

    const whereClause = `WHERE ${conditions.join(" AND ")}`;

    const sql = `
      SELECT
        wilaya,
        medicine_id,
        commercial_name,
        generic_dci_name,
        search_count,
        unique_users
      FROM v_unmet_demand
      ${whereClause}
      ORDER BY search_count DESC, unique_users DESC
      LIMIT $${paramIdx++} OFFSET $${paramIdx++}
    `;

    params.push(options.limit, options.offset);

    const { rows } = await this.pool.query(sql, params);
    return rows.map((r) => ({
      wilaya: r.wilaya,
      medicine_id: r.medicine_id,
      commercial_name: r.commercial_name,
      generic_dci_name: r.generic_dci_name,
      search_count: parseInt(r.search_count, 10) || 0,
      unique_users: parseInt(r.unique_users, 10) || 0,
    }));
  }

  async getWilayaSummary(): Promise<WilayaDemandSummaryRow[]> {
    const { rows } = await this.pool.query(
      `SELECT
         COALESCE(wilaya, 'Unknown') AS wilaya,
         SUM(search_count)::bigint AS unmet_search_count,
         COUNT(DISTINCT medicine_id)::bigint AS distinct_medicines_count,
         SUM(unique_users)::bigint AS affected_users_count
       FROM v_unmet_demand
       GROUP BY wilaya
       ORDER BY unmet_search_count DESC`,
    );

    return rows.map((r) => ({
      wilaya: r.wilaya,
      unmet_search_count: parseInt(r.unmet_search_count, 10) || 0,
      distinct_medicines_count: parseInt(r.distinct_medicines_count, 10) || 0,
      affected_users_count: parseInt(r.affected_users_count, 10) || 0,
    }));
  }

  async getTrends(days: number, wilaya?: string): Promise<DailyDemandTrendRow[]> {
    const params: unknown[] = [days];
    let wilayaFilter = "";

    if (wilaya) {
      wilayaFilter = "AND sl.wilaya ILIKE $2";
      params.push(wilaya);
    }

    const { rows } = await this.pool.query(
      `SELECT
         date_trunc('day', sl.searched_at)::date::text AS date,
         sl.wilaya,
         COUNT(*)::bigint AS unmet_search_count,
         COUNT(DISTINCT sl.user_id)::bigint AS unique_users_count
       FROM search_logs sl
       WHERE sl.found_in_stock = false
         AND sl.searched_at >= now() - ($1 || ' days')::interval
         ${wilayaFilter}
       GROUP BY date_trunc('day', sl.searched_at)::date, sl.wilaya
       ORDER BY date DESC, unmet_search_count DESC`,
      params,
    );

    return rows.map((r) => ({
      date: r.date,
      wilaya: r.wilaya,
      unmet_search_count: parseInt(r.unmet_search_count, 10) || 0,
      unique_users_count: parseInt(r.unique_users_count, 10) || 0,
    }));
  }
}
