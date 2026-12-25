-- MiTok 通用 Supabase / PostgREST 家庭拼车共享配额池建表与行级安全策略（RLS）
-- 适用于标准 Supabase（公域）或任意兼容 PostgREST + GoTrue Auth 的 PostgreSQL BaaS 实例。
-- 核心安全承诺：
--   1. 所有表开启 PostgreSQL RLS；
--   2. 任意登录用户仅能查询「自己所在的家庭组」数据，不同家庭组之间完全互不可见；
--   3. 成员仅能写入自己名下（user_uid = auth.uid()）的脱敏用量，无法篡改他人记录；
--   4. 建组与凭邀请码入组通过 SECURITY DEFINER RPC 完成，杜绝遍历全站邀请码。

CREATE EXTENSION IF NOT EXISTS pgcrypto;

-- 1. 家庭拼车组表
CREATE TABLE IF NOT EXISTS public.mitok_family_groups (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  name text NOT NULL DEFAULT '家庭拼车',
  invite_code text NOT NULL UNIQUE,
  seat_count integer NOT NULL DEFAULT 5 CHECK (seat_count >= 2 AND seat_count <= 32),
  owner_uid uuid NOT NULL,
  owner_label text NOT NULL DEFAULT '车主',
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);

-- 2. 家庭组成员与份额权重表
CREATE TABLE IF NOT EXISTS public.mitok_family_members (
  group_id uuid NOT NULL REFERENCES public.mitok_family_groups(id) ON DELETE CASCADE,
  user_uid uuid NOT NULL,
  display_name text NOT NULL DEFAULT '成员',
  role text NOT NULL DEFAULT 'member' CHECK (role IN ('owner', 'member')),
  weight numeric(6,2) NOT NULL DEFAULT 1 CHECK (weight > 0 AND weight <= 100),
  action text NOT NULL DEFAULT 'normal' CHECK (action IN ('normal', 'warn', 'pause')),
  joined_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (group_id, user_uid)
);

CREATE INDEX IF NOT EXISTS idx_mitok_family_members_user
  ON public.mitok_family_members (user_uid, joined_at DESC);

-- 3. 成员脱敏用量上报表（零正文、零标题、零代码路径，仅纯统计指标）
CREATE TABLE IF NOT EXISTS public.mitok_family_usage (
  group_id uuid NOT NULL REFERENCES public.mitok_family_groups(id) ON DELETE CASCADE,
  user_uid uuid NOT NULL,
  device_id text NOT NULL DEFAULT 'default',
  cycle_key text NOT NULL DEFAULT '7d',
  pool_key text NOT NULL DEFAULT 'all',
  cost_usd numeric(12,4) NOT NULL DEFAULT 0,
  today_cost_usd numeric(12,4) NOT NULL DEFAULT 0,
  total_tokens bigint NOT NULL DEFAULT 0,
  call_count integer NOT NULL DEFAULT 0,
  cache_hit_rate numeric(6,4) NOT NULL DEFAULT 0,
  high_context_calls integer NOT NULL DEFAULT 0,
  official_remaining_pct numeric(5,1),
  official_reset_time timestamptz,
  synced_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (group_id, user_uid, device_id, cycle_key, pool_key)
);

CREATE INDEX IF NOT EXISTS idx_mitok_family_usage_group_cycle
  ON public.mitok_family_usage (group_id, cycle_key, pool_key);

-- 3b. 自愿上榜 Token 竞技台表（与家庭车物理隔离；默认不上榜，仅存周期脱敏总值、缓存率与 TPS）
CREATE TABLE IF NOT EXISTS public.mitok_arena_entries (
  user_uid uuid PRIMARY KEY,
  display_name text NOT NULL DEFAULT '匿名极客',
  is_anonymous boolean NOT NULL DEFAULT false,
  opted_in boolean NOT NULL DEFAULT true,
  today_date text NOT NULL DEFAULT '',
  today_tokens bigint NOT NULL DEFAULT 0,
  today_cost_usd numeric(12,4) NOT NULL DEFAULT 0,
  week_tokens bigint NOT NULL DEFAULT 0,
  week_cost_usd numeric(12,4) NOT NULL DEFAULT 0,
  week_call_count integer NOT NULL DEFAULT 0,
  week_cache_hit_rate numeric(6,4) NOT NULL DEFAULT 0,
  week_avg_tps numeric(8,2) NOT NULL DEFAULT 0,
  lifetime_tokens bigint NOT NULL DEFAULT 0,
  lifetime_cache_hit_rate numeric(6,4) NOT NULL DEFAULT 0,
  lifetime_avg_tps numeric(8,2) NOT NULL DEFAULT 0,
  today_models jsonb NOT NULL DEFAULT '[]'::jsonb,
  week_models jsonb NOT NULL DEFAULT '[]'::jsonb,
  lifetime_models jsonb NOT NULL DEFAULT '[]'::jsonb,
  synced_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);

ALTER TABLE public.mitok_arena_entries ADD COLUMN IF NOT EXISTS today_models jsonb NOT NULL DEFAULT '[]'::jsonb;
ALTER TABLE public.mitok_arena_entries ADD COLUMN IF NOT EXISTS week_models jsonb NOT NULL DEFAULT '[]'::jsonb;
ALTER TABLE public.mitok_arena_entries ADD COLUMN IF NOT EXISTS lifetime_models jsonb NOT NULL DEFAULT '[]'::jsonb;

CREATE INDEX IF NOT EXISTS idx_mitok_arena_entries_week
  ON public.mitok_arena_entries (opted_in, week_tokens DESC);

-- 3c. 多机榜单明细表：按 (user_uid, device_id) 独立上报，由 RPC 原子聚合写入 mitok_arena_entries（防同账号两台 Mac 互相覆盖；退榜自动级联清空）
CREATE TABLE IF NOT EXISTS public.mitok_arena_devices (
  user_uid uuid NOT NULL REFERENCES public.mitok_arena_entries(user_uid) ON DELETE CASCADE,
  device_id text NOT NULL,
  today_date text NOT NULL DEFAULT '',
  today_tokens bigint NOT NULL DEFAULT 0,
  today_cost_usd numeric(12,4) NOT NULL DEFAULT 0,
  week_tokens bigint NOT NULL DEFAULT 0,
  week_cost_usd numeric(12,4) NOT NULL DEFAULT 0,
  week_call_count integer NOT NULL DEFAULT 0,
  week_cache_hit_rate numeric(6,4) NOT NULL DEFAULT 0,
  week_avg_tps numeric(8,2) NOT NULL DEFAULT 0,
  lifetime_tokens bigint NOT NULL DEFAULT 0,
  lifetime_cache_hit_rate numeric(6,4) NOT NULL DEFAULT 0,
  lifetime_avg_tps numeric(8,2) NOT NULL DEFAULT 0,
  today_models jsonb NOT NULL DEFAULT '[]'::jsonb,
  week_models jsonb NOT NULL DEFAULT '[]'::jsonb,
  lifetime_models jsonb NOT NULL DEFAULT '[]'::jsonb,
  synced_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (user_uid, device_id)
);

ALTER TABLE public.mitok_arena_devices ADD COLUMN IF NOT EXISTS today_models jsonb NOT NULL DEFAULT '[]'::jsonb;
ALTER TABLE public.mitok_arena_devices ADD COLUMN IF NOT EXISTS week_models jsonb NOT NULL DEFAULT '[]'::jsonb;
ALTER TABLE public.mitok_arena_devices ADD COLUMN IF NOT EXISTS lifetime_models jsonb NOT NULL DEFAULT '[]'::jsonb;

-- 3d. 竞技台防恶意刷榜黑名单与物理合理性护栏（仅 service_role/管理员可读写黑名单；表级 CHECK 同时拦截直写与 RPC）
CREATE TABLE IF NOT EXISTS public.mitok_arena_bans (
  user_uid uuid PRIMARY KEY,
  reason text NOT NULL DEFAULT '',
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE OR REPLACE FUNCTION public.mitok_is_arena_banned(p_uid uuid)
RETURNS boolean
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = public
AS $$
  SELECT EXISTS (
    SELECT 1 FROM public.mitok_arena_bans WHERE user_uid = p_uid
  );
$$;

CREATE OR REPLACE FUNCTION public.mitok_models_sane(
  p_models jsonb,
  p_max_tokens bigint,
  p_max_cost numeric
)
RETURNS boolean
LANGUAGE sql
IMMUTABLE
SET search_path = public
AS $$
  SELECT
    jsonb_typeof(p_models) = 'array'
    AND jsonb_array_length(p_models) <= 20
    AND NOT EXISTS (
      SELECT 1
      FROM jsonb_array_elements(p_models) AS elem
      WHERE jsonb_typeof(elem) <> 'object'
         OR NOT (CASE WHEN jsonb_typeof(elem->'m') = 'string' THEN length(elem->>'m') BETWEEN 1 AND 64 ELSE false END)
         OR NOT (CASE WHEN jsonb_typeof(elem->'t') = 'number' THEN (elem->>'t')::numeric BETWEEN 0 AND p_max_tokens::numeric ELSE false END)
         OR NOT (CASE WHEN NOT (elem ? 'c') THEN true WHEN jsonb_typeof(elem->'c') = 'number' THEN (elem->>'c')::numeric BETWEEN 0 AND p_max_cost ELSE false END)
         OR NOT (CASE WHEN NOT (elem ? 'n') THEN true WHEN jsonb_typeof(elem->'n') = 'number' THEN (elem->>'n')::numeric BETWEEN 0 AND 5000000 ELSE false END)
         OR NOT (CASE WHEN NOT (elem ? 'h') THEN true WHEN jsonb_typeof(elem->'h') = 'number' THEN (elem->>'h')::numeric BETWEEN 0 AND 1 ELSE false END)
         OR NOT (CASE WHEN NOT (elem ? 'tps') THEN true WHEN jsonb_typeof(elem->'tps') = 'number' THEN (elem->>'tps')::numeric BETWEEN 0 AND 1000 ELSE false END)
    );
$$;

ALTER TABLE public.mitok_arena_entries
  DROP CONSTRAINT IF EXISTS chk_arena_entries_sanity,
  ADD CONSTRAINT chk_arena_entries_sanity CHECK (
    length(display_name) <= 64
    AND length(today_date) <= 16
    AND today_tokens BETWEEN 0 AND 15000000000
    AND week_tokens BETWEEN 0 AND 60000000000
    AND lifetime_tokens BETWEEN 0 AND 500000000000
    AND today_cost_usd BETWEEN 0 AND 5000
    AND week_cost_usd BETWEEN 0 AND 25000
    AND week_call_count BETWEEN 0 AND 500000
    AND week_cache_hit_rate BETWEEN 0 AND 1
    AND lifetime_cache_hit_rate BETWEEN 0 AND 1
    AND week_avg_tps BETWEEN 0 AND 1000
    AND lifetime_avg_tps BETWEEN 0 AND 1000
    AND (week_tokens = 0 OR (week_call_count > 0 AND week_tokens <= week_call_count::bigint * 2000000))
    AND public.mitok_models_sane(today_models, 15000000000, 5000)
    AND public.mitok_models_sane(week_models, 60000000000, 25000)
    AND public.mitok_models_sane(lifetime_models, 500000000000, 250000)
  );

ALTER TABLE public.mitok_arena_devices
  DROP CONSTRAINT IF EXISTS chk_arena_devices_sanity,
  ADD CONSTRAINT chk_arena_devices_sanity CHECK (
    length(device_id) <= 64
    AND length(today_date) <= 16
    AND today_tokens BETWEEN 0 AND 15000000000
    AND week_tokens BETWEEN 0 AND 60000000000
    AND lifetime_tokens BETWEEN 0 AND 500000000000
    AND today_cost_usd BETWEEN 0 AND 5000
    AND week_cost_usd BETWEEN 0 AND 25000
    AND week_call_count BETWEEN 0 AND 500000
    AND week_cache_hit_rate BETWEEN 0 AND 1
    AND lifetime_cache_hit_rate BETWEEN 0 AND 1
    AND week_avg_tps BETWEEN 0 AND 1000
    AND lifetime_avg_tps BETWEEN 0 AND 1000
    AND (week_tokens = 0 OR (week_call_count > 0 AND week_tokens <= week_call_count::bigint * 2000000))
    AND public.mitok_models_sane(today_models, 15000000000, 5000)
    AND public.mitok_models_sane(week_models, 60000000000, 25000)
    AND public.mitok_models_sane(lifetime_models, 500000000000, 250000)
  );

-- 4. RLS 辅助判定函数（SECURITY DEFINER 避免自引用死循环）
CREATE OR REPLACE FUNCTION public.mitok_is_group_member(p_group_id uuid)
RETURNS boolean
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = public
AS $$
  SELECT EXISTS (
    SELECT 1 FROM public.mitok_family_members
    WHERE group_id = p_group_id AND user_uid = auth.uid()
  );
$$;

CREATE OR REPLACE FUNCTION public.mitok_is_group_owner(p_group_id uuid)
RETURNS boolean
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = public
AS $$
  SELECT EXISTS (
    SELECT 1 FROM public.mitok_family_groups
    WHERE id = p_group_id AND owner_uid = auth.uid()
  );
$$;

-- 5. 安全 RPC：创建家庭车（自动生成 8 位随机邀请码并将当前登录用户设为车主）
CREATE OR REPLACE FUNCTION public.mitok_create_family_group(
  p_name text DEFAULT '家庭拼车',
  p_seat_count integer DEFAULT 5,
  p_owner_name text DEFAULT '车主'
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_uid uuid := auth.uid();
  v_seats integer := GREATEST(2, LEAST(32, COALESCE(p_seat_count, 5)));
  v_name text := COALESCE(NULLIF(trim(p_name), ''), '家庭拼车');
  v_owner text := COALESCE(NULLIF(trim(p_owner_name), ''), '车主');
  v_code text;
  v_gid uuid;
BEGIN
  IF v_uid IS NULL THEN
    RAISE EXCEPTION 'Unauthorized';
  END IF;
  v_code := upper(substr(replace(gen_random_uuid()::text, '-', ''), 1, 8));
  INSERT INTO public.mitok_family_groups (name, invite_code, seat_count, owner_uid, owner_label)
  VALUES (left(v_name, 48), v_code, v_seats, v_uid, left(v_owner, 32))
  RETURNING id INTO v_gid;

  INSERT INTO public.mitok_family_members (group_id, user_uid, display_name, role, weight, action)
  VALUES (v_gid, v_uid, left(v_owner, 32), 'owner', 1, 'normal');

  RETURN jsonb_build_object(
    'id', v_gid,
    'name', left(v_name, 48),
    'invite_code', v_code,
    'seat_count', v_seats
  );
END;
$$;

-- 6. 安全 RPC：凭邀请码加入家庭车（校验席位上限，幂等加入，绝不暴露其他组）
CREATE OR REPLACE FUNCTION public.mitok_join_family_group(
  p_invite_code text,
  p_display_name text DEFAULT '成员'
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_uid uuid := auth.uid();
  v_code text := upper(trim(COALESCE(p_invite_code, '')));
  v_name text := COALESCE(NULLIF(trim(p_display_name), ''), '成员');
  v_group public.mitok_family_groups%ROWTYPE;
  v_count integer;
  v_exists boolean;
BEGIN
  IF v_uid IS NULL THEN
    RAISE EXCEPTION 'Unauthorized';
  END IF;
  IF length(v_code) < 6 THEN
    RAISE EXCEPTION '邀请码格式无效';
  END IF;

  SELECT * INTO v_group FROM public.mitok_family_groups WHERE invite_code = v_code LIMIT 1;
  IF NOT FOUND THEN
    RAISE EXCEPTION '邀请码不存在或已失效';
  END IF;

  SELECT EXISTS (
    SELECT 1 FROM public.mitok_family_members WHERE group_id = v_group.id AND user_uid = v_uid
  ) INTO v_exists;

  IF NOT v_exists THEN
    SELECT count(*) INTO v_count FROM public.mitok_family_members WHERE group_id = v_group.id;
    IF v_count >= v_group.seat_count THEN
      RAISE EXCEPTION '该家庭车人数已满（上限 % 人）', v_group.seat_count;
    END IF;
    INSERT INTO public.mitok_family_members (group_id, user_uid, display_name, role, weight, action)
    VALUES (v_group.id, v_uid, left(v_name, 32), 'member', 1, 'normal');
  ELSE
    UPDATE public.mitok_family_members
    SET display_name = left(v_name, 32)
    WHERE group_id = v_group.id AND user_uid = v_uid;
  END IF;

  RETURN jsonb_build_object(
    'id', v_group.id,
    'name', v_group.name,
    'seat_count', v_group.seat_count
  );
END;
$$;

-- 7. 安全 RPC：仅车主可重置邀请码（旧邀请码立刻作废）
CREATE OR REPLACE FUNCTION public.mitok_rotate_invite_code(p_group_id uuid)
RETURNS text
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_uid uuid := auth.uid();
  v_code text := upper(substr(replace(gen_random_uuid()::text, '-', ''), 1, 8));
BEGIN
  IF v_uid IS NULL OR NOT public.mitok_is_group_owner(p_group_id) THEN
    RAISE EXCEPTION '仅车主可重置邀请码';
  END IF;
  UPDATE public.mitok_family_groups
  SET invite_code = v_code, updated_at = now()
  WHERE id = p_group_id;
  RETURN v_code;
END;
$$;

-- 7a. 辅助函数：将多台设备的分模型明细 JSONB 数组按模型名合并（Token/成本/轮数求和，缓存率与 TPS 按 Token 量加权，取 Top 12）
CREATE OR REPLACE FUNCTION public.mitok_merge_model_stats(p_arrays jsonb)
RETURNS jsonb
LANGUAGE sql
IMMUTABLE
SET search_path = public
AS $$
  SELECT COALESCE(jsonb_agg(obj ORDER BY (obj->>'t')::bigint DESC), '[]'::jsonb)
  FROM (
    SELECT jsonb_build_object(
      'm', m,
      't', SUM(t)::bigint,
      'c', ROUND(SUM(c)::numeric, 4),
      'n', SUM(n)::integer,
      'h', COALESCE(ROUND((SUM(h * t) / NULLIF(SUM(t), 0))::numeric, 4), 0),
      'tps', COALESCE(ROUND((SUM(CASE WHEN tps > 0 THEN tps * t ELSE 0 END) / NULLIF(SUM(CASE WHEN tps > 0 THEN t ELSE 0 END), 0))::numeric, 2), 0)
    ) AS obj
    FROM (
      SELECT
        left(trim(elem->>'m'), 64) AS m,
        GREATEST(0, COALESCE((elem->>'t')::bigint, 0)) AS t,
        GREATEST(0, COALESCE((elem->>'c')::numeric, 0)) AS c,
        GREATEST(0, COALESCE((elem->>'n')::integer, 0)) AS n,
        LEAST(1, GREATEST(0, COALESCE((elem->>'h')::numeric, 0))) AS h,
        LEAST(1000, GREATEST(0, COALESCE((elem->>'tps')::numeric, 0))) AS tps
      FROM jsonb_array_elements(CASE WHEN jsonb_typeof(p_arrays) = 'array' THEN p_arrays ELSE '[]'::jsonb END) arr,
           LATERAL jsonb_array_elements(CASE WHEN jsonb_typeof(arr) = 'array' THEN arr ELSE '[]'::jsonb END) elem
      WHERE jsonb_typeof(elem) = 'object'
        AND COALESCE(trim(elem->>'m'), '') <> ''
        AND COALESCE((elem->>'t')::bigint, 0) > 0
    ) flat
    GROUP BY m
    ORDER BY SUM(t) DESC
    LIMIT 12
  ) grouped;
$$;

-- 7b. 安全 RPC：多机原子汇总上报榜单（含分模型明细合并；保留线上改花名/匿名，退榜后绝不复活；前端继续只读单表 mitok_arena_entries）
DROP FUNCTION IF EXISTS public.mitok_sync_arena_device(text, text, bigint, numeric, bigint, numeric, integer, numeric, numeric, bigint, numeric, numeric, boolean, text, boolean);
CREATE OR REPLACE FUNCTION public.mitok_sync_arena_device(
  p_device_id text,
  p_today_date text,
  p_today_tokens bigint,
  p_today_cost_usd numeric,
  p_week_tokens bigint,
  p_week_cost_usd numeric,
  p_week_call_count integer,
  p_week_cache_hit_rate numeric,
  p_week_avg_tps numeric,
  p_lifetime_tokens bigint,
  p_lifetime_cache_hit_rate numeric,
  p_lifetime_avg_tps numeric,
  p_upsert_entry boolean DEFAULT false,
  p_display_name text DEFAULT NULL,
  p_is_anonymous boolean DEFAULT NULL,
  p_today_models jsonb DEFAULT '[]'::jsonb,
  p_week_models jsonb DEFAULT '[]'::jsonb,
  p_lifetime_models jsonb DEFAULT '[]'::jsonb
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_uid uuid := auth.uid();
  v_dev text := COALESCE(NULLIF(left(trim(p_device_id), 32), ''), 'device');
  v_entry public.mitok_arena_entries%ROWTYPE;
  v_dev_count integer := 1;
  v_today_tokens bigint := 0;
  v_today_cost numeric(12,4) := 0;
  v_week_tokens bigint := 0;
  v_week_cost numeric(12,4) := 0;
  v_week_calls integer := 0;
  v_week_hit numeric(6,4) := 0;
  v_week_tps numeric(8,2) := 0;
  v_life_tokens bigint := 0;
  v_life_hit numeric(6,4) := 0;
  v_life_tps numeric(8,2) := 0;
  v_today_models jsonb := '[]'::jsonb;
  v_week_models jsonb := '[]'::jsonb;
  v_life_models jsonb := '[]'::jsonb;
BEGIN
  IF v_uid IS NULL THEN
    RAISE EXCEPTION 'Unauthorized';
  END IF;
  IF public.mitok_is_arena_banned(v_uid) THEN
    RAISE EXCEPTION 'Forbidden';
  END IF;

  IF p_upsert_entry THEN
    INSERT INTO public.mitok_arena_entries (user_uid, display_name, is_anonymous, opted_in, synced_at, updated_at)
    VALUES (
      v_uid,
      COALESCE(NULLIF(left(trim(p_display_name), 32), ''), '匿名极客'),
      COALESCE(p_is_anonymous, false),
      true,
      now(),
      now()
    )
    ON CONFLICT (user_uid) DO UPDATE SET
      display_name = COALESCE(NULLIF(left(trim(p_display_name), 32), ''), mitok_arena_entries.display_name),
      is_anonymous = COALESCE(p_is_anonymous, mitok_arena_entries.is_anonymous),
      opted_in = true,
      updated_at = now();
  END IF;

  SELECT * INTO v_entry FROM public.mitok_arena_entries WHERE user_uid = v_uid;
  IF NOT FOUND OR NOT v_entry.opted_in THEN
    RETURN jsonb_build_object('exists', false);
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM public.mitok_arena_devices WHERE user_uid = v_uid AND device_id = v_dev
  ) AND (
    SELECT count(*) FROM public.mitok_arena_devices WHERE user_uid = v_uid
  ) >= 10 THEN
    RAISE EXCEPTION 'Too many devices';
  END IF;

  INSERT INTO public.mitok_arena_devices (
    user_uid, device_id, today_date, today_tokens, today_cost_usd,
    week_tokens, week_cost_usd, week_call_count, week_cache_hit_rate, week_avg_tps,
    lifetime_tokens, lifetime_cache_hit_rate, lifetime_avg_tps,
    today_models, week_models, lifetime_models, synced_at
  )
  VALUES (
    v_uid, v_dev, COALESCE(p_today_date, ''), GREATEST(0, COALESCE(p_today_tokens, 0)), GREATEST(0, COALESCE(p_today_cost_usd, 0)),
    GREATEST(0, COALESCE(p_week_tokens, 0)), GREATEST(0, COALESCE(p_week_cost_usd, 0)), GREATEST(0, COALESCE(p_week_call_count, 0)),
    LEAST(1, GREATEST(0, COALESCE(p_week_cache_hit_rate, 0))), GREATEST(0, COALESCE(p_week_avg_tps, 0)),
    GREATEST(0, COALESCE(p_lifetime_tokens, 0)), LEAST(1, GREATEST(0, COALESCE(p_lifetime_cache_hit_rate, 0))),
    GREATEST(0, COALESCE(p_lifetime_avg_tps, 0)),
    CASE WHEN jsonb_typeof(p_today_models) = 'array' THEN p_today_models ELSE '[]'::jsonb END,
    CASE WHEN jsonb_typeof(p_week_models) = 'array' THEN p_week_models ELSE '[]'::jsonb END,
    CASE WHEN jsonb_typeof(p_lifetime_models) = 'array' THEN p_lifetime_models ELSE '[]'::jsonb END,
    now()
  )
  ON CONFLICT (user_uid, device_id) DO UPDATE SET
    today_date = EXCLUDED.today_date,
    today_tokens = EXCLUDED.today_tokens,
    today_cost_usd = EXCLUDED.today_cost_usd,
    week_tokens = EXCLUDED.week_tokens,
    week_cost_usd = EXCLUDED.week_cost_usd,
    week_call_count = EXCLUDED.week_call_count,
    week_cache_hit_rate = EXCLUDED.week_cache_hit_rate,
    week_avg_tps = EXCLUDED.week_avg_tps,
    lifetime_tokens = EXCLUDED.lifetime_tokens,
    lifetime_cache_hit_rate = EXCLUDED.lifetime_cache_hit_rate,
    lifetime_avg_tps = EXCLUDED.lifetime_avg_tps,
    today_models = EXCLUDED.today_models,
    week_models = EXCLUDED.week_models,
    lifetime_models = EXCLUDED.lifetime_models,
    synced_at = now();

  SELECT
    COUNT(*)::integer,
    COALESCE(SUM(CASE WHEN today_date = COALESCE(p_today_date, '') THEN today_tokens ELSE 0 END), 0)::bigint,
    COALESCE(SUM(CASE WHEN today_date = COALESCE(p_today_date, '') THEN today_cost_usd ELSE 0 END), 0)::numeric(12,4),
    COALESCE(SUM(CASE WHEN synced_at >= now() - interval '7 days' THEN week_tokens ELSE 0 END), 0)::bigint,
    COALESCE(SUM(CASE WHEN synced_at >= now() - interval '7 days' THEN week_cost_usd ELSE 0 END), 0)::numeric(12,4),
    COALESCE(SUM(CASE WHEN synced_at >= now() - interval '7 days' THEN week_call_count ELSE 0 END), 0)::integer,
    COALESCE(
      SUM(CASE WHEN synced_at >= now() - interval '7 days' AND week_tokens > 0 THEN week_cache_hit_rate * week_tokens ELSE 0 END)
      / NULLIF(SUM(CASE WHEN synced_at >= now() - interval '7 days' AND week_tokens > 0 THEN week_tokens ELSE 0 END), 0),
      0
    )::numeric(6,4),
    COALESCE(
      SUM(CASE WHEN synced_at >= now() - interval '7 days' AND week_avg_tps > 0 AND week_tokens > 0 THEN week_avg_tps * week_tokens ELSE 0 END)
      / NULLIF(SUM(CASE WHEN synced_at >= now() - interval '7 days' AND week_avg_tps > 0 AND week_tokens > 0 THEN week_tokens ELSE 0 END), 0),
      0
    )::numeric(8,2),
    COALESCE(SUM(lifetime_tokens), 0)::bigint,
    COALESCE(
      SUM(CASE WHEN lifetime_tokens > 0 THEN lifetime_cache_hit_rate * lifetime_tokens ELSE 0 END)
      / NULLIF(SUM(CASE WHEN lifetime_tokens > 0 THEN lifetime_tokens ELSE 0 END), 0),
      0
    )::numeric(6,4),
    COALESCE(
      SUM(CASE WHEN lifetime_avg_tps > 0 AND lifetime_tokens > 0 THEN lifetime_avg_tps * lifetime_tokens ELSE 0 END)
      / NULLIF(SUM(CASE WHEN lifetime_avg_tps > 0 AND lifetime_tokens > 0 THEN lifetime_tokens ELSE 0 END), 0),
      0
    )::numeric(8,2),
    public.mitok_merge_model_stats(COALESCE(jsonb_agg(today_models) FILTER (WHERE today_date = COALESCE(p_today_date, '')), '[]'::jsonb)),
    public.mitok_merge_model_stats(COALESCE(jsonb_agg(week_models) FILTER (WHERE synced_at >= now() - interval '7 days'), '[]'::jsonb)),
    public.mitok_merge_model_stats(COALESCE(jsonb_agg(lifetime_models), '[]'::jsonb))
  INTO v_dev_count, v_today_tokens, v_today_cost, v_week_tokens, v_week_cost, v_week_calls, v_week_hit, v_week_tps, v_life_tokens, v_life_hit, v_life_tps, v_today_models, v_week_models, v_life_models
  FROM public.mitok_arena_devices
  WHERE user_uid = v_uid;

  UPDATE public.mitok_arena_entries SET
    today_date = COALESCE(p_today_date, ''),
    today_tokens = v_today_tokens,
    today_cost_usd = v_today_cost,
    week_tokens = v_week_tokens,
    week_cost_usd = v_week_cost,
    week_call_count = v_week_calls,
    week_cache_hit_rate = v_week_hit,
    week_avg_tps = v_week_tps,
    lifetime_tokens = v_life_tokens,
    lifetime_cache_hit_rate = v_life_hit,
    lifetime_avg_tps = v_life_tps,
    today_models = v_today_models,
    week_models = v_week_models,
    lifetime_models = v_life_models,
    synced_at = now(),
    updated_at = now()
  WHERE user_uid = v_uid;

  RETURN jsonb_build_object(
    'exists', true,
    'display_name', v_entry.display_name,
    'is_anonymous', v_entry.is_anonymous,
    'device_count', v_dev_count
  );
END;
$$;

-- 7c. 全网共建公共重置日历表与安全共识 RPC（零隐私：仅收经证实的“老周期提前打断”事件，拦截新增用户与自然 7 天到期，底表禁止直查，至少 3 个独立账号共识才对外公开）
CREATE TABLE IF NOT EXISTS public.mitok_reset_reports (
  user_uid uuid NOT NULL,
  pool text NOT NULL CHECK (pool IN ('gemini', 'claude')),
  day_bucket text NOT NULL,
  cycle_start_at timestamptz NOT NULL,
  prev_cycle_start_at timestamptz NOT NULL,
  keep_cycle_end boolean NOT NULL DEFAULT false,
  reported_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (user_uid, pool, day_bucket)
);

ALTER TABLE public.mitok_reset_reports ADD COLUMN IF NOT EXISTS prev_cycle_start_at timestamptz;
ALTER TABLE public.mitok_reset_reports ADD COLUMN IF NOT EXISTS keep_cycle_end boolean NOT NULL DEFAULT false;

CREATE INDEX IF NOT EXISTS idx_mitok_reset_reports_pool_start
  ON public.mitok_reset_reports (pool, cycle_start_at DESC);

DROP FUNCTION IF EXISTS public.mitok_report_quota_reset(text, timestamptz);
DROP FUNCTION IF EXISTS public.mitok_report_quota_reset(text, timestamptz, timestamptz);
CREATE OR REPLACE FUNCTION public.mitok_report_quota_reset(
  p_pool text,
  p_cycle_start_at timestamptz,
  p_prev_cycle_start_at timestamptz,
  p_keep_cycle_end boolean DEFAULT false
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_uid uuid := auth.uid();
  v_pool text := lower(trim(COALESCE(p_pool, '')));
  v_day text;
  v_gap interval;
BEGIN
  IF v_uid IS NULL THEN
    RAISE EXCEPTION 'Unauthorized';
  END IF;
  IF public.mitok_is_arena_banned(v_uid) THEN
    RAISE EXCEPTION 'Forbidden';
  END IF;
  IF v_pool NOT IN ('gemini', 'claude') THEN
    RAISE EXCEPTION 'Invalid pool';
  END IF;
  IF p_cycle_start_at IS NULL
     OR p_prev_cycle_start_at IS NULL
     OR p_cycle_start_at < now() - interval '7 days 1 hour'
     OR p_cycle_start_at > now() + interval '10 minutes' THEN
    RAISE EXCEPTION 'Out of range reset timestamps';
  END IF;
  v_gap := p_cycle_start_at - p_prev_cycle_start_at;
  -- 硬门禁：仅接收 3 小时 ~ 6 天 18 小时之间的中途提前重置，彻底过滤新增用户与自然 7 天到期重置
  IF v_gap < interval '3 hours' OR v_gap > interval '6 days 18 hours' THEN
    RAISE EXCEPTION 'Not an early reset';
  END IF;
  v_day := to_char(p_cycle_start_at AT TIME ZONE 'UTC', 'YYYY-MM-DD');
  INSERT INTO public.mitok_reset_reports (user_uid, pool, day_bucket, cycle_start_at, prev_cycle_start_at, keep_cycle_end, reported_at)
  VALUES (v_uid, v_pool, v_day, p_cycle_start_at, p_prev_cycle_start_at, COALESCE(p_keep_cycle_end, false), now())
  ON CONFLICT (user_uid, pool, day_bucket) DO UPDATE SET
    cycle_start_at = EXCLUDED.cycle_start_at,
    prev_cycle_start_at = EXCLUDED.prev_cycle_start_at,
    keep_cycle_end = EXCLUDED.keep_cycle_end,
    reported_at = now()
  WHERE abs(EXTRACT(EPOCH FROM (mitok_reset_reports.cycle_start_at - EXCLUDED.cycle_start_at))) > 300
     OR mitok_reset_reports.keep_cycle_end IS DISTINCT FROM EXCLUDED.keep_cycle_end;
  RETURN jsonb_build_object('ok', true, 'pool', v_pool, 'cycle_start_at', p_cycle_start_at, 'keep_cycle_end', COALESCE(p_keep_cycle_end, false));
END;
$$;

DROP FUNCTION IF EXISTS public.mitok_public_shared_resets(integer);
CREATE OR REPLACE FUNCTION public.mitok_public_shared_resets(
  p_min_reporters integer DEFAULT 3
)
RETURNS TABLE (
  id text,
  "timestamp" timestamptz,
  pool text,
  note text,
  reporter_count integer,
  keep_cycle_end boolean
)
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = public
AS $$
  WITH ordered AS (
    SELECT
      user_uid,
      pool,
      cycle_start_at,
      COALESCE(keep_cycle_end, false) AS keep_cycle_end,
      CASE
        WHEN LAG(cycle_start_at) OVER (PARTITION BY pool ORDER BY cycle_start_at) IS NULL
          OR cycle_start_at - LAG(cycle_start_at) OVER (PARTITION BY pool ORDER BY cycle_start_at) > interval '12 hours'
        THEN 1 ELSE 0
      END AS is_new_wave
    FROM public.mitok_reset_reports
    WHERE cycle_start_at >= now() - interval '180 days'
      AND prev_cycle_start_at IS NOT NULL
      AND (cycle_start_at - prev_cycle_start_at) BETWEEN interval '3 hours' AND interval '6 days 18 hours'
  ),
  waves AS (
    SELECT user_uid, pool, cycle_start_at, keep_cycle_end,
      SUM(is_new_wave) OVER (PARTITION BY pool ORDER BY cycle_start_at) AS wave_id
    FROM ordered
  ),
  stats AS (
    SELECT
      pool,
      wave_id,
      COUNT(DISTINCT user_uid)::integer AS reporter_count,
      PERCENTILE_CONT(0.5) WITHIN GROUP (ORDER BY EXTRACT(EPOCH FROM cycle_start_at)) AS median_epoch
    FROM waves
    GROUP BY pool, wave_id
    HAVING COUNT(DISTINCT user_uid) >= GREATEST(3, COALESCE(p_min_reporters, 3))
  )
  SELECT
    'crowd:' || s.pool || ':' || to_char(MIN(w.cycle_start_at) AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS"Z"') AS id,
    MIN(w.cycle_start_at) AS "timestamp",
    s.pool,
    CASE
      WHEN COUNT(*) FILTER (WHERE w.keep_cycle_end) * 2 >= COUNT(*)
        THEN '全网共识中途重置·到期不变（' || s.reporter_count || ' 人同步）'
      ELSE '全网共识重置（' || s.reporter_count || ' 人同步）'
    END AS note,
    s.reporter_count,
    (COUNT(*) FILTER (WHERE w.keep_cycle_end) * 2 >= COUNT(*)) AS keep_cycle_end
  FROM stats s
  JOIN waves w
    ON w.pool = s.pool
   AND w.wave_id = s.wave_id
   AND EXTRACT(EPOCH FROM w.cycle_start_at) >= s.median_epoch - 21600
  GROUP BY s.pool, s.wave_id, s.reporter_count
  ORDER BY MIN(w.cycle_start_at) ASC;
$$;

-- 7d. 平台管理员权限表与全量家庭车只读总览 RPC（仅 owner 可授权/撤销 admin；普通用户 RLS 保持严格组内隔离）
CREATE TABLE IF NOT EXISTS public.mitok_platform_admins (
  user_uid uuid PRIMARY KEY,
  role text NOT NULL DEFAULT 'admin' CHECK (role IN ('owner', 'admin')),
  display_name text NOT NULL DEFAULT '',
  granted_by uuid,
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE OR REPLACE FUNCTION public.mitok_is_platform_admin(p_uid uuid DEFAULT auth.uid())
RETURNS boolean
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = public
AS $$
  SELECT EXISTS (SELECT 1 FROM public.mitok_platform_admins WHERE user_uid = p_uid);
$$;

CREATE OR REPLACE FUNCTION public.mitok_is_platform_owner(p_uid uuid DEFAULT auth.uid())
RETURNS boolean
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = public
AS $$
  SELECT EXISTS (SELECT 1 FROM public.mitok_platform_admins WHERE user_uid = p_uid AND role = 'owner');
$$;

CREATE OR REPLACE FUNCTION public.mitok_admin_family_overview()
RETURNS jsonb
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_uid uuid := auth.uid();
  v_is_admin boolean := false;
  v_is_owner boolean := false;
  v_groups jsonb := '[]'::jsonb;
  v_admins jsonb := '[]'::jsonb;
  v_known jsonb := '[]'::jsonb;
BEGIN
  IF v_uid IS NULL THEN
    RETURN jsonb_build_object('is_admin', false, 'is_owner', false, 'groups', '[]'::jsonb, 'admins', '[]'::jsonb, 'known_users', '[]'::jsonb);
  END IF;
  SELECT EXISTS (SELECT 1 FROM public.mitok_platform_admins WHERE user_uid = v_uid),
         EXISTS (SELECT 1 FROM public.mitok_platform_admins WHERE user_uid = v_uid AND role = 'owner')
    INTO v_is_admin, v_is_owner;
  IF NOT v_is_admin THEN
    RETURN jsonb_build_object('is_admin', false, 'is_owner', false, 'groups', '[]'::jsonb, 'admins', '[]'::jsonb, 'known_users', '[]'::jsonb);
  END IF;

  WITH usage_agg AS (
    SELECT group_id, user_uid,
           SUM(cost_usd)::numeric(12,4) AS cost_usd,
           SUM(total_tokens)::bigint AS total_tokens,
           CASE WHEN SUM(total_tokens) > 0 THEN SUM(cache_hit_rate * total_tokens) / SUM(total_tokens) ELSE 0 END AS cache_hit_rate,
           MAX(synced_at) AS last_seen_at
    FROM public.mitok_family_usage
    WHERE cycle_key = '7d' AND pool_key = 'all'
    GROUP BY group_id, user_uid
  ),
  latest_live AS (
    SELECT DISTINCT ON (group_id) group_id, official_remaining_pct, official_reset_time
    FROM public.mitok_family_usage
    WHERE cycle_key = '7d' AND pool_key = 'all'
      AND official_remaining_pct IS NOT NULL
      AND synced_at >= now() - interval '7 days'
    ORDER BY group_id, synced_at DESC
  ),
  group_calc AS (
    SELECT g.id, g.name, g.seat_count, g.owner_uid, g.owner_label, g.created_at,
           ll.official_remaining_pct, ll.official_reset_time,
           COUNT(m.user_uid)::int AS member_count,
           GREATEST(1, COALESCE(SUM(GREATEST(0.01, m.weight)), 0) + GREATEST(0, g.seat_count - COUNT(m.user_uid))) AS total_weight,
           COALESCE(SUM(COALESCE(u.cost_usd, 0)), 0)::numeric(12,4) AS reported_total_cost_usd,
           COALESCE(SUM(COALESCE(u.total_tokens, 0)), 0)::bigint AS reported_total_tokens
    FROM public.mitok_family_groups g
    LEFT JOIN public.mitok_family_members m ON m.group_id = g.id
    LEFT JOIN usage_agg u ON u.group_id = g.id AND u.user_uid = m.user_uid
    LEFT JOIN latest_live ll ON ll.group_id = g.id
    GROUP BY g.id, ll.official_remaining_pct, ll.official_reset_time
  )
  SELECT COALESCE(jsonb_agg(
    jsonb_build_object(
      'id', gc.id,
      'name', gc.name,
      'seat_count', gc.seat_count,
      'owner_uid', gc.owner_uid,
      'owner_label', gc.owner_label,
      'created_at', gc.created_at,
      'member_count', gc.member_count,
      'reported_total_cost_usd', gc.reported_total_cost_usd,
      'reported_total_tokens', gc.reported_total_tokens,
      'official_remaining_pct', gc.official_remaining_pct,
      'estimated_pool_cap_usd', CASE
        WHEN gc.official_remaining_pct IS NOT NULL AND (100 - gc.official_remaining_pct) >= 5 AND gc.reported_total_cost_usd > 0
        THEN ROUND(gc.reported_total_cost_usd / ((100 - gc.official_remaining_pct) / 100.0))
        ELSE NULL
      END,
      'members', COALESCE((
        SELECT jsonb_agg(
          jsonb_build_object(
            'user_uid', m.user_uid,
            'display_name', m.display_name,
            'role', m.role,
            'action', m.action,
            'cost_usd', COALESCE(u.cost_usd, 0),
            'total_tokens', COALESCE(u.total_tokens, 0),
            'cache_hit_rate', ROUND(COALESCE(u.cache_hit_rate, 0)::numeric, 4),
            'effective_share_pct', ROUND((GREATEST(0.01, m.weight) / gc.total_weight * 100)::numeric, 1),
            'share_of_reported_pct', CASE WHEN gc.reported_total_cost_usd > 0 THEN ROUND((COALESCE(u.cost_usd, 0) / gc.reported_total_cost_usd * 100)::numeric, 1) ELSE 0 END,
            'used_pool_pct', CASE
              WHEN gc.official_remaining_pct IS NOT NULL AND gc.reported_total_cost_usd > 0
              THEN ROUND(((100 - gc.official_remaining_pct) * COALESCE(u.cost_usd, 0) / gc.reported_total_cost_usd)::numeric, 1)
              WHEN gc.official_remaining_pct IS NOT NULL THEN 0
              ELSE NULL
            END,
            'last_seen_at', u.last_seen_at
          ) ORDER BY COALESCE(u.cost_usd, 0) DESC, m.display_name ASC
        )
        FROM public.mitok_family_members m
        LEFT JOIN usage_agg u ON u.group_id = m.group_id AND u.user_uid = m.user_uid
        WHERE m.group_id = gc.id
      ), '[]'::jsonb)
    ) ORDER BY gc.reported_total_cost_usd DESC, gc.created_at DESC
  ), '[]'::jsonb) INTO v_groups
  FROM group_calc gc;

  SELECT COALESCE(jsonb_agg(
    jsonb_build_object('user_uid', a.user_uid, 'role', a.role, 'display_name', a.display_name, 'created_at', a.created_at)
    ORDER BY (a.role = 'owner') DESC, a.created_at ASC
  ), '[]'::jsonb) INTO v_admins
  FROM public.mitok_platform_admins a;

  IF v_is_owner THEN
    SELECT COALESCE(jsonb_agg(jsonb_build_object('user_uid', k.user_uid, 'display_name', k.display_name) ORDER BY k.display_name ASC), '[]'::jsonb)
      INTO v_known
    FROM (
      SELECT DISTINCT ON (user_uid) user_uid, display_name
      FROM (
        SELECT user_uid, display_name, 1 AS prio FROM public.mitok_family_members WHERE length(trim(display_name)) > 0
        UNION ALL
        SELECT user_uid, display_name, 2 AS prio FROM public.mitok_arena_entries WHERE length(trim(display_name)) > 0
      ) s
      ORDER BY user_uid, prio ASC
    ) k;
  END IF;

  RETURN jsonb_build_object('is_admin', true, 'is_owner', v_is_owner, 'groups', v_groups, 'admins', v_admins, 'known_users', v_known);
END;
$$;

CREATE OR REPLACE FUNCTION public.mitok_admin_manage_role(
  p_target_uid uuid,
  p_grant boolean,
  p_display_name text DEFAULT ''
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_uid uuid := auth.uid();
  v_existing_role text;
BEGIN
  IF v_uid IS NULL OR NOT public.mitok_is_platform_owner(v_uid) THEN
    RAISE EXCEPTION 'Forbidden';
  END IF;
  IF p_target_uid IS NULL THEN
    RAISE EXCEPTION 'Invalid target';
  END IF;
  SELECT role INTO v_existing_role FROM public.mitok_platform_admins WHERE user_uid = p_target_uid;
  IF v_existing_role = 'owner' THEN
    RAISE EXCEPTION 'Cannot modify owner role';
  END IF;
  IF p_grant THEN
    INSERT INTO public.mitok_platform_admins (user_uid, role, display_name, granted_by)
    VALUES (p_target_uid, 'admin', COALESCE(NULLIF(left(trim(p_display_name), 32), ''), left(p_target_uid::text, 8)), v_uid)
    ON CONFLICT (user_uid) DO UPDATE SET
      display_name = COALESCE(NULLIF(EXCLUDED.display_name, ''), mitok_platform_admins.display_name),
      granted_by = v_uid;
  ELSE
    DELETE FROM public.mitok_platform_admins WHERE user_uid = p_target_uid AND role = 'admin';
  END IF;
  RETURN jsonb_build_object('ok', true);
END;
$$;

-- 8. 启用 RLS 与严格组内隔离策略
ALTER TABLE public.mitok_platform_admins ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.mitok_family_groups ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.mitok_family_members ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.mitok_family_usage ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.mitok_arena_entries ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.mitok_arena_devices ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.mitok_arena_bans ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.mitok_reset_reports ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS mitok_groups_select ON public.mitok_family_groups;
CREATE POLICY mitok_groups_select ON public.mitok_family_groups
  FOR SELECT TO authenticated USING (public.mitok_is_group_member(id));

DROP POLICY IF EXISTS mitok_groups_update ON public.mitok_family_groups;
CREATE POLICY mitok_groups_update ON public.mitok_family_groups
  FOR UPDATE TO authenticated USING (owner_uid = auth.uid()) WITH CHECK (owner_uid = auth.uid());

DROP POLICY IF EXISTS mitok_groups_delete ON public.mitok_family_groups;
CREATE POLICY mitok_groups_delete ON public.mitok_family_groups
  FOR DELETE TO authenticated USING (owner_uid = auth.uid());

DROP POLICY IF EXISTS mitok_members_select ON public.mitok_family_members;
CREATE POLICY mitok_members_select ON public.mitok_family_members
  FOR SELECT TO authenticated USING (public.mitok_is_group_member(group_id));

DROP POLICY IF EXISTS mitok_members_update_owner ON public.mitok_family_members;
CREATE POLICY mitok_members_update_owner ON public.mitok_family_members
  FOR UPDATE TO authenticated
  USING (public.mitok_is_group_owner(group_id))
  WITH CHECK (public.mitok_is_group_owner(group_id));

DROP POLICY IF EXISTS mitok_members_delete ON public.mitok_family_members;
CREATE POLICY mitok_members_delete ON public.mitok_family_members
  FOR DELETE TO authenticated
  USING (public.mitok_is_group_owner(group_id) OR user_uid = auth.uid());

DROP POLICY IF EXISTS mitok_usage_select ON public.mitok_family_usage;
CREATE POLICY mitok_usage_select ON public.mitok_family_usage
  FOR SELECT TO authenticated USING (public.mitok_is_group_member(group_id));

DROP POLICY IF EXISTS mitok_usage_insert_self ON public.mitok_family_usage;
CREATE POLICY mitok_usage_insert_self ON public.mitok_family_usage
  FOR INSERT TO authenticated
  WITH CHECK (user_uid = auth.uid() AND public.mitok_is_group_member(group_id));

DROP POLICY IF EXISTS mitok_usage_update_self ON public.mitok_family_usage;
CREATE POLICY mitok_usage_update_self ON public.mitok_family_usage
  FOR UPDATE TO authenticated
  USING (user_uid = auth.uid() AND public.mitok_is_group_member(group_id))
  WITH CHECK (user_uid = auth.uid() AND public.mitok_is_group_member(group_id));

DROP POLICY IF EXISTS mitok_usage_delete_self ON public.mitok_family_usage;
CREATE POLICY mitok_usage_delete_self ON public.mitok_family_usage
  FOR DELETE TO authenticated
  USING (user_uid = auth.uid() OR public.mitok_is_group_owner(group_id));

DROP POLICY IF EXISTS mitok_arena_select_public ON public.mitok_arena_entries;
CREATE POLICY mitok_arena_select_public ON public.mitok_arena_entries
  FOR SELECT TO anon
  USING (opted_in = true AND NOT public.mitok_is_arena_banned(user_uid));

DROP POLICY IF EXISTS mitok_arena_select ON public.mitok_arena_entries;
CREATE POLICY mitok_arena_select ON public.mitok_arena_entries
  FOR SELECT TO authenticated
  USING ((opted_in = true OR user_uid = auth.uid()) AND NOT public.mitok_is_arena_banned(user_uid));

DROP POLICY IF EXISTS mitok_arena_insert_self ON public.mitok_arena_entries;
CREATE POLICY mitok_arena_insert_self ON public.mitok_arena_entries
  FOR INSERT TO authenticated
  WITH CHECK (user_uid = auth.uid() AND NOT public.mitok_is_arena_banned(auth.uid()));

DROP POLICY IF EXISTS mitok_arena_update_self ON public.mitok_arena_entries;
CREATE POLICY mitok_arena_update_self ON public.mitok_arena_entries
  FOR UPDATE TO authenticated
  USING (user_uid = auth.uid() AND NOT public.mitok_is_arena_banned(auth.uid()))
  WITH CHECK (user_uid = auth.uid() AND NOT public.mitok_is_arena_banned(auth.uid()));

DROP POLICY IF EXISTS mitok_arena_delete_self ON public.mitok_arena_entries;
CREATE POLICY mitok_arena_delete_self ON public.mitok_arena_entries
  FOR DELETE TO authenticated
  USING (user_uid = auth.uid());

DROP POLICY IF EXISTS mitok_arena_devices_self ON public.mitok_arena_devices;
CREATE POLICY mitok_arena_devices_self ON public.mitok_arena_devices
  FOR SELECT TO authenticated
  USING (user_uid = auth.uid());

-- 9. 授权（标准 Supabase 角色；兼容平台如使用带实例后缀的角色名，部署时替换角色后缀即可）
REVOKE ALL ON public.mitok_arena_bans, public.mitok_reset_reports, public.mitok_platform_admins FROM PUBLIC, anon, authenticated;
REVOKE INSERT, UPDATE, DELETE ON public.mitok_arena_devices FROM authenticated;
GRANT SELECT, UPDATE, DELETE ON public.mitok_family_groups TO authenticated;
GRANT SELECT, INSERT, UPDATE, DELETE ON public.mitok_family_members TO authenticated;
GRANT SELECT, INSERT, UPDATE, DELETE ON public.mitok_family_usage TO authenticated;
GRANT SELECT ON public.mitok_arena_entries TO anon;
GRANT SELECT, INSERT, UPDATE, DELETE ON public.mitok_arena_entries TO authenticated;
GRANT SELECT ON public.mitok_arena_devices TO authenticated;
GRANT ALL ON public.mitok_family_groups, public.mitok_family_members, public.mitok_family_usage, public.mitok_arena_entries, public.mitok_arena_devices, public.mitok_arena_bans, public.mitok_reset_reports, public.mitok_platform_admins TO service_role;
GRANT EXECUTE ON FUNCTION
  public.mitok_is_arena_banned(uuid),
  public.mitok_models_sane(jsonb, bigint, numeric),
  public.mitok_public_shared_resets(integer)
TO anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION
  public.mitok_is_group_member(uuid),
  public.mitok_is_group_owner(uuid),
  public.mitok_create_family_group(text, integer, text),
  public.mitok_join_family_group(text, text),
  public.mitok_rotate_invite_code(uuid),
  public.mitok_merge_model_stats(jsonb),
  public.mitok_sync_arena_device(text, text, bigint, numeric, bigint, numeric, integer, numeric, numeric, bigint, numeric, numeric, boolean, text, boolean, jsonb, jsonb, jsonb),
  public.mitok_report_quota_reset(text, timestamptz, timestamptz, boolean),
  public.mitok_is_platform_admin(uuid),
  public.mitok_is_platform_owner(uuid),
  public.mitok_admin_family_overview(),
  public.mitok_admin_manage_role(uuid, boolean, text)
TO authenticated, service_role;

NOTIFY pgrst, 'reload schema';
