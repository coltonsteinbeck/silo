#!/bin/bash
set -euo pipefail

SCRIPT_NAME=$(basename "$0")
SCRIPT_DIR=$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" >/dev/null 2>&1 && pwd)
ENV_FILE=${MIGRATE_ENV_FILE:-"$SCRIPT_DIR/../.env"}

TARGET="local"
DB_URL_OVERRIDE="${MIGRATE_DB_URL:-}"
DRY_RUN="false"
STATUS_ONLY="false"
CONFIRM_PROD="false"

print_help() {
    cat <<'EOF'
Usage:
    bash scripts/migrate.sh [options]

Options:
    --target <local|dev|prod|remote>   Migration target (default: local)
    --db-url <postgres-url>            Explicit credential-free database URL override
    --dry-run                          Show pending migrations without applying
    --status                           Show migration status without applying
    --confirm-prod                     Required guard for --target prod
    -h, --help                         Show this help message

Target URL resolution:
    local:
        --db-url > LOCAL_DB_URL > DATABASE_LOCAL_URL > DATABASE_URL > postgresql://postgres:postgres@127.0.0.1:54322/postgres
    dev:
        --db-url > DEV_DB_URL > DATABASE_DEV_URL > derived from DEV_DB_IDENTIFIER + SUPABASE_DEV_PW
    prod:
        --db-url > PROD_DB_URL > DATABASE_PROD_URL > derived from HOSTED_DB_IDENTIFIER + SUPABASE_PW
    remote:
        --db-url > DATABASE_URL

Notes:
    - MIGRATE_DB_URL supplies a credential-bearing override without putting it in process arguments.
    - Only pending migrations are applied.
    - Applied migrations are discovered from schema migration tables if present.
EOF
}

if [ -f "$ENV_FILE" ]; then
    set -a
    # shellcheck source=/dev/null
    . "$ENV_FILE"
    set +a
fi

MIGRATIONS_DIR=${MIGRATIONS_DIR:-"$SCRIPT_DIR/../supabase/migrations"}
LOCAL_POSTGRES_COMPAT_INIT=${LOCAL_POSTGRES_COMPAT_INIT:-"$SCRIPT_DIR/../docker/postgres-init/000_supabase_compat.sql"}

normalize_identifier() {
    local value="$1"
    value=$(echo "$value" | xargs)
    if [[ "$value" == db.* ]]; then
        echo "${value#db.}"
    else
        echo "$value"
    fi
}

bool_true() {
    local lowered
    lowered=$(printf '%s' "$1" | tr '[:upper:]' '[:lower:]')
    case "$lowered" in
        1|true|yes|y)
            return 0
            ;;
        *)
            return 1
            ;;
    esac
}

extract_host() {
    echo "$1" | sed -E 's|^[^:]+://([^@]+@)?([^:/?]+).*|\2|'
}

is_local_host() {
    case "$1" in
        localhost|127.0.0.1|host.docker.internal|::1)
            return 0
            ;;
        *)
            return 1
            ;;
    esac
}

require_cmd() {
    if ! command -v "$1" >/dev/null 2>&1; then
        echo "Error: required command not found: $1" >&2
        exit 1
    fi
}

build_db_url() {
    local identifier="$1"
    local password="$2"
    local ssl_enabled="$3"
    local normalized
    local encoded_password
    local suffix=""

    normalized=$(normalize_identifier "$identifier")
    encoded_password=$(DB_PASSWORD_INPUT="$password" bun --no-env-file -e 'console.log(encodeURIComponent(process.env.DB_PASSWORD_INPUT))')

    if bool_true "$ssl_enabled"; then
        suffix='?sslmode=verify-full'
    fi

    echo "postgresql://postgres:${encoded_password}@db.${normalized}:5432/postgres${suffix}"
}

resolve_db_url() {
    local shared_ssl
    shared_ssl=${DB_SSL:-true}

    case "$TARGET" in
        local)
            if [ -n "$DB_URL_OVERRIDE" ]; then
                echo "$DB_URL_OVERRIDE"
            elif [ -n "${LOCAL_DB_URL:-}" ]; then
                echo "$LOCAL_DB_URL"
            elif [ -n "${DATABASE_LOCAL_URL:-}" ]; then
                echo "$DATABASE_LOCAL_URL"
            elif [ -n "${DATABASE_URL:-}" ]; then
                echo "$DATABASE_URL"
            else
                echo "postgresql://postgres:postgres@127.0.0.1:54322/postgres"
            fi
            ;;
        dev)
            if [ -n "$DB_URL_OVERRIDE" ]; then
                echo "$DB_URL_OVERRIDE"
            elif [ -n "${DEV_DB_URL:-}" ]; then
                echo "$DEV_DB_URL"
            elif [ -n "${DATABASE_DEV_URL:-}" ]; then
                echo "$DATABASE_DEV_URL"
            elif [ -n "${DEV_DB_IDENTIFIER:-}" ] && [ -n "${SUPABASE_DEV_PW:-}" ]; then
                build_db_url "$DEV_DB_IDENTIFIER" "$SUPABASE_DEV_PW" "${DEV_DB_SSL:-$shared_ssl}"
            else
                echo "Error: unable to resolve dev DB URL. Set MIGRATE_DB_URL, DEV_DB_URL, DATABASE_DEV_URL, or DEV_DB_IDENTIFIER + SUPABASE_DEV_PW" >&2
                exit 1
            fi
            ;;
        prod)
            if [ -n "$DB_URL_OVERRIDE" ]; then
                echo "$DB_URL_OVERRIDE"
            elif [ -n "${PROD_DB_URL:-}" ]; then
                echo "$PROD_DB_URL"
            elif [ -n "${DATABASE_PROD_URL:-}" ]; then
                echo "$DATABASE_PROD_URL"
            elif [ -n "${HOSTED_DB_IDENTIFIER:-}" ] && [ -n "${SUPABASE_PW:-}" ]; then
                build_db_url "$HOSTED_DB_IDENTIFIER" "$SUPABASE_PW" "${PROD_DB_SSL:-$shared_ssl}"
            else
                echo "Error: unable to resolve prod DB URL. Set MIGRATE_DB_URL, PROD_DB_URL, DATABASE_PROD_URL, or HOSTED_DB_IDENTIFIER + SUPABASE_PW" >&2
                exit 1
            fi
            ;;
        remote)
            if [ -n "$DB_URL_OVERRIDE" ]; then
                echo "$DB_URL_OVERRIDE"
            elif [ -n "${DATABASE_URL:-}" ]; then
                echo "$DATABASE_URL"
            else
                echo "Error: --target remote requires MIGRATE_DB_URL or DATABASE_URL" >&2
                exit 1
            fi
            ;;
        *)
            echo "Error: unsupported target '$TARGET'" >&2
            exit 1
            ;;
    esac
}

tracking_table_count() {
    SILO_CLIENT_URL="$1" bun --no-env-file "$SCRIPT_DIR/postgres-client.mjs" "$TARGET" psql -tA -v ON_ERROR_STOP=1 <<'SQL'
SELECT COUNT(*)
FROM information_schema.tables
WHERE (table_schema = 'public' AND table_name = 'schema_migrations')
     OR (table_schema = 'supabase_migrations' AND table_name IN ('schema_migrations', 'migrations'));
SQL
}

fetch_applied_migration_keys() {
    SILO_CLIENT_URL="$1" bun --no-env-file "$SCRIPT_DIR/postgres-client.mjs" "$TARGET" psql -tA -v ON_ERROR_STOP=1 <<'SQL'
CREATE OR REPLACE FUNCTION pg_temp.collect_migration_keys()
RETURNS TABLE(migration_key text)
LANGUAGE plpgsql
AS $$
DECLARE
    rec RECORD;
BEGIN
    FOR rec IN
        SELECT table_schema, table_name
        FROM information_schema.tables
        WHERE (table_schema = 'public' AND table_name = 'schema_migrations')
             OR (table_schema = 'supabase_migrations' AND table_name IN ('schema_migrations', 'migrations'))
    LOOP
        IF EXISTS (
            SELECT 1
            FROM information_schema.columns
            WHERE table_schema = rec.table_schema
                AND table_name = rec.table_name
                AND column_name = 'filename'
        ) THEN
            RETURN QUERY EXECUTE format(
                'SELECT filename::text FROM %I.%I WHERE filename IS NOT NULL',
                rec.table_schema,
                rec.table_name
            );
        END IF;

        IF EXISTS (
            SELECT 1
            FROM information_schema.columns
            WHERE table_schema = rec.table_schema
                AND table_name = rec.table_name
                AND column_name = 'version'
        ) THEN
            RETURN QUERY EXECUTE format(
                'SELECT version::text FROM %I.%I WHERE version IS NOT NULL',
                rec.table_schema,
                rec.table_name
            );
        END IF;

        IF EXISTS (
            SELECT 1
            FROM information_schema.columns
            WHERE table_schema = rec.table_schema
                AND table_name = rec.table_name
                AND column_name = 'name'
        ) THEN
            RETURN QUERY EXECUTE format(
                'SELECT name::text FROM %I.%I WHERE name IS NOT NULL',
                rec.table_schema,
                rec.table_name
            );
        END IF;
    END LOOP;
END;
$$;

SELECT migration_key
FROM pg_temp.collect_migration_keys()
WHERE migration_key IS NOT NULL
    AND btrim(migration_key) <> ''
ORDER BY 1;
SQL
}

apply_migration_with_tracking() {
    local db_url="$1"
    shift
    local migration_file
    local filename
    local acl_phase
    local acl_capture
    local acl_provenance
    local migration_sql
    local -a sources=() filenames=()
    local grantors_capture="$SCRIPT_DIR/../supabase/migrations/20261130221000_record_voice_provider_quota_grantors.sql"

    for migration_file in "$@"; do
        filename=$(basename "$migration_file")
        filenames+=("$filename")
        acl_phase=''
        acl_provenance=''
        acl_capture="$SCRIPT_DIR/../supabase/migrations/20261130190000_record_quota_acl_grantors.sql"
        case "$filename" in
            20261129192000_allow_backend_quota_identity_read.sql)
                acl_phase='voice'
                acl_capture="$SCRIPT_DIR/../supabase/migrations/20261130170600_record_voice_quota_acl_roles.sql"
                acl_provenance="$grantors_capture"
                ;;
            20261129235900_confirm_quota_recovery.sql) acl_phase='schema' ;;
            20261130123000_grant_backend_provider_quota_recovery.sql)
                acl_phase='provider'
                acl_capture="$SCRIPT_DIR/../supabase/migrations/20261130160200_record_quota_acl_provenance.sql"
                acl_provenance="$grantors_capture"
                ;;
            20261130160000_grant_backend_image_rejection_recovery.sql)
                acl_phase='image'
                acl_capture="$grantors_capture"
                acl_provenance="$SCRIPT_DIR/../supabase/migrations/20261130231100_record_image_rejection_grantors.sql"
                ;;
            20261130145900_scope_quota_receipt_visibility.sql) acl_phase='receipt' ;;
        esac
        if [ -n "$acl_phase" ]; then
            sources+=(-c "SET LOCAL silo.quota_acl_capture = '${acl_phase}-before'" -f "$acl_capture")
        fi
        if [ -n "$acl_provenance" ]; then
            sources+=(-f "$acl_provenance")
        fi
        if [ "$filename" = '20261129180106_validate_image_rejection_evidence.sql' ]; then
            # Preserve the applied file while allowing a receipt table restored in a different column order.
            migration_sql=$(sed 's/^INSERT INTO app_private\.image_rejection_reason_rewrite_receipts$/& (idempotency_key, reservation_created_at)/' "$migration_file")
            sources+=(-c "$migration_sql")
        else
            sources+=(-f "$migration_file")
        fi
        if [ "$acl_phase" = 'voice' ]; then
            # Retire the historical table-wide policies before this ACL replay commits.
            sources+=(-f "$SCRIPT_DIR/../supabase/migrations/20261130125800_keep_quota_reservations_guild_scoped.sql")
        fi
        if [ -n "$acl_phase" ]; then
            sources+=(-c "SET LOCAL silo.quota_acl_capture = '${acl_phase}-after'" -f "$acl_capture")
        fi
        if [ -n "$acl_provenance" ]; then
            sources+=(-f "$acl_provenance")
        fi
    done

    SILO_CLIENT_URL="$db_url" bun --no-env-file "$SCRIPT_DIR/postgres-client.mjs" "$TARGET" psql -v ON_ERROR_STOP=1 --single-transaction \
        -v mig_filenames="$(printf '%s\n' "${filenames[@]}")" \
        "${sources[@]}" \
        -f - <<'SQL'
INSERT INTO public.schema_migrations (filename)
SELECT string_to_table(:'mig_filenames', E'\n')
ON CONFLICT (filename) DO NOTHING;
SQL
}

quota_migration_companions() {
    case "$1" in
        20261129180106_validate_image_rejection_evidence.sql)
            printf '%s\n' '20261129235900_confirm_quota_recovery.sql' \
                '20261130145900_scope_quota_receipt_visibility.sql'
            ;;
        20261129235900_confirm_quota_recovery.sql)
            printf '%s\n' '20261130145900_scope_quota_receipt_visibility.sql'
            ;;
    esac
}

migration_is_applied() {
    local migration_file="$1"
    local applied_keys="$2"
    local filename
    local stem
    local prefix

    filename=$(basename "$migration_file")
    stem="${filename%.sql}"
    prefix="${stem%%_*}"

    if printf '%s\n' "$applied_keys" | grep -Fxq "$filename"; then
        return 0
    fi

    if printf '%s\n' "$applied_keys" | grep -Fxq "$stem"; then
        return 0
    fi

    if [ -n "$prefix" ] && printf '%s\n' "$applied_keys" | grep -Fxq "$prefix"; then
        return 0
    fi

    return 1
}

while [ $# -gt 0 ]; do
    case "$1" in
        --target)
            if [ $# -lt 2 ]; then
                echo "Error: --target requires a value" >&2
                exit 1
            fi
            TARGET="$2"
            shift 2
            ;;
        --db-url)
            if [ $# -lt 2 ]; then
                echo "Error: --db-url requires a credential-free database URL" >&2
                exit 1
            fi
            case "$2" in
                *'@'*|*'?'*|*'#'*) echo "Use MIGRATE_DB_URL for credentials or connection options" >&2; exit 1 ;;
                postgres://*|postgresql://*) DB_URL_OVERRIDE="$2" ;;
                *) echo "Invalid database URL" >&2; exit 1 ;;
            esac
            shift 2
            ;;
        --dry-run)
            DRY_RUN="true"
            shift
            ;;
        --status)
            STATUS_ONLY="true"
            shift
            ;;
        --confirm-prod)
            CONFIRM_PROD="true"
            shift
            ;;
        -h|--help)
            print_help
            exit 0
            ;;
        *)
            echo "Error: unknown argument '$1'" >&2
            print_help
            exit 1
            ;;
    esac
done

if [ "$TARGET" = "prod" ] && [ "$CONFIRM_PROD" != "true" ]; then
    echo "Safety check failed: --target prod requires --confirm-prod" >&2
    exit 1
fi

require_cmd psql
require_cmd bun

DB_URL=$(resolve_db_url)
TARGET_HOST=$(extract_host "$DB_URL")

if [ "$TARGET" = "local" ] && ! is_local_host "$TARGET_HOST"; then
    echo "Safety check failed: local target must resolve to localhost; got '$TARGET_HOST'" >&2
    exit 1
fi

if { [ "$TARGET" = "dev" ] || [ "$TARGET" = "prod" ]; } && is_local_host "$TARGET_HOST"; then
    echo "Safety check failed: '$TARGET' target resolved to local host '$TARGET_HOST'" >&2
    exit 1
fi

echo "Running database migrations"
echo "Target:  $TARGET"
echo "DB host: $TARGET_HOST"

MIGRATION_FILES=()
while IFS= read -r migration_file; do
    MIGRATION_FILES+=("$migration_file")
done < <(find "$MIGRATIONS_DIR" -maxdepth 1 -type f -name '*.sql' | sort)

if [ ${#MIGRATION_FILES[@]} -eq 0 ]; then
    echo "No migration files found in $MIGRATIONS_DIR"
    exit 0
fi

TABLE_COUNT=$(tracking_table_count "$DB_URL" | tr -d '\r')
if [ "$STATUS_ONLY" = "true" ] || [ "$DRY_RUN" = "true" ]; then
    if [ "$TABLE_COUNT" = "0" ]; then
        echo "Warning: no schema migration tracking table detected; all files will be treated as pending"
    fi
else
    if [ "$TARGET" = "local" ] && [ -f "$LOCAL_POSTGRES_COMPAT_INIT" ]; then
        echo "Ensuring local PostgreSQL compatibility roles and auth helpers"
        SILO_CLIENT_URL="$DB_URL" bun --no-env-file "$SCRIPT_DIR/postgres-client.mjs" "$TARGET" psql -v ON_ERROR_STOP=1 -f "$LOCAL_POSTGRES_COMPAT_INIT"
    fi

    if [ "$TABLE_COUNT" = "0" ]; then
        echo "Initializing public.schema_migrations for a fresh database"
    fi
    SILO_CLIENT_URL="$DB_URL" bun --no-env-file "$SCRIPT_DIR/postgres-client.mjs" "$TARGET" psql -v ON_ERROR_STOP=1 <<'SQL'
CREATE TABLE IF NOT EXISTS public.schema_migrations (
    filename TEXT PRIMARY KEY,
    applied_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

ALTER TABLE public.schema_migrations ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON TABLE public.schema_migrations FROM PUBLIC;

DO $$
DECLARE role_name TEXT;
BEGIN
    FOR role_name IN SELECT rolname FROM pg_roles
      WHERE rolname IN ('anon', 'authenticated', 'service_role', 'authenticator')
    LOOP
        EXECUTE format(
            'REVOKE ALL ON TABLE public.schema_migrations FROM %I',
            role_name
        );
    END LOOP;

    IF NOT EXISTS (
        SELECT 1 FROM pg_policy
        WHERE polrelid = 'public.schema_migrations'::regclass
          AND polname = 'schema_migrations_backend_acl'
    ) THEN
        EXECUTE 'CREATE POLICY schema_migrations_backend_acl ON public.schema_migrations FOR ALL TO PUBLIC USING (true) WITH CHECK (true)';
    END IF;
END
$$;
SQL
    TABLE_COUNT="1"
fi

APPLIED_KEYS=$(fetch_applied_migration_keys "$DB_URL" | tr -d '\r' || true)

PENDING_FILES=()
APPLIED_FILES=()

for migration in "${MIGRATION_FILES[@]}"; do
    if migration_is_applied "$migration" "$APPLIED_KEYS"; then
        APPLIED_FILES+=("$migration")
    else
        PENDING_FILES+=("$migration")
    fi
done

echo "Total migration files: ${#MIGRATION_FILES[@]}"
echo "Already applied:       ${#APPLIED_FILES[@]}"
echo "Pending:               ${#PENDING_FILES[@]}"

if [ ${#PENDING_FILES[@]} -gt 0 ]; then
    echo "Pending migrations:"
    for migration in "${PENDING_FILES[@]}"; do
        echo "  - $(basename "$migration")"
    done
fi

if [ "$STATUS_ONLY" = "true" ]; then
    exit 0
fi

if [ "$DRY_RUN" = "true" ]; then
    echo "Dry run complete. No migrations were applied."
    exit 0
fi

if [ ${#PENDING_FILES[@]} -eq 0 ]; then
    echo "No pending migrations to apply."
    exit 0
fi

assert_quota_replay_safe() {
    local filename="$1"
    local successor
    local -a successors
    case "$filename" in
        20261002232142_managed_guild_policies.sql)
            successors=(20261129235900_confirm_quota_recovery.sql)
            ;;
        027_atomic_quota_reservations.sql)
            successors=(
                20261129235900_confirm_quota_recovery.sql
                20261130130000_lock_quota_guild_before_user.sql
                20261130160100_lock_quota_guild_before_attempt.sql
                20261130220500_skip_locked_quota_reservations.sql
            )
            ;;
        20261127082110_recover_voice_quota_starts.sql)
            successors=(
                20261130145800_preserve_quota_recovery_lock_order.sql
                20261130185500_reconcile_only_measured_voice_quota.sql
            )
            ;;
        20261125234019_settle_rejected_image_reservations.sql)
            successors=(20261130145800_preserve_quota_recovery_lock_order.sql 20261130220500_skip_locked_quota_reservations.sql)
            ;;
        20261126202219_preserve_measured_voice_quota.sql)
            successors=(20261130220500_skip_locked_quota_reservations.sql)
            ;;
        20261129164803_guard_journaled_provider_quota_attempts.sql)
            successors=(
                20261129235900_confirm_quota_recovery.sql
                20261130120000_preserve_quota_reservation_scope.sql
                20261130125900_confirm_journaled_provider_release.sql
                20261130170500_page_quota_expiry_reconciliation.sql
                20261130195500_resolve_abandoned_quota_without_estimates.sql
                20261130220500_skip_locked_quota_reservations.sql
            )
            ;;
        20261129235900_confirm_quota_recovery.sql)
            successors=(
                20261130120000_preserve_quota_reservation_scope.sql
                20261130145900_scope_quota_receipt_visibility.sql
                20261130220500_skip_locked_quota_reservations.sql
            )
            ;;
        20261130120000_preserve_quota_reservation_scope.sql|20261130170500_page_quota_expiry_reconciliation.sql)
            successors=(20261130220500_skip_locked_quota_reservations.sql)
            ;;
        20261130123000_grant_backend_provider_quota_recovery.sql)
            successors=(20261130160200_record_quota_acl_provenance.sql)
            ;;
        *) return ;;
    esac

    for successor in "${successors[@]}"; do
        if migration_is_applied "$successor" "$APPLIED_KEYS"; then
            printf 'Cannot replay quota migration %s while %s is still tracked\n' "$filename" "$successor" >&2
            return 1
        fi
    done
}

for migration in "${PENDING_FILES[@]}"; do
    assert_quota_replay_safe "$(basename "$migration")"
done

for migration in "${PENDING_FILES[@]}"; do
    if migration_is_applied "$migration" "$APPLIED_KEYS"; then continue; fi
    batch=("$migration")
    while IFS= read -r companion; do
        if ! migration_is_applied "$companion" "$APPLIED_KEYS"; then
            batch+=("$(dirname "$migration")/$companion")
        fi
    done < <(quota_migration_companions "$(basename "$migration")")
    for source in "${batch[@]}"; do
        echo "Applying $(basename "$source")..."
    done
    apply_migration_with_tracking "$DB_URL" "${batch[@]}"
    APPLIED_KEYS+=$'\n'"$(printf '%s\n' "${batch[@]##*/}")"
done

echo "Migrations complete"
