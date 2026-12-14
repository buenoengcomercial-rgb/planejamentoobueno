export type Json =
  | string
  | number
  | boolean
  | null
  | { [key: string]: Json | undefined }
  | Json[]

export type Database = {
  // Allows to automatically instantiate createClient with right options
  // instead of createClient<Database, { PostgrestVersion: 'XX' }>(URL, KEY)
  __InternalSupabase: {
    PostgrestVersion: "14.5"
  }
  public: {
    Tables: {
      additives: {
        Row: {
          created_at: string
          created_by: string | null
          data: NonNullable<Json>
          id: string
          imported_at: string | null
          name: string | null
          project_id: string
          status: string | null
          updated_at: string
          version: number | null
        }
        ComputedFields: never
        Insert: {
          created_at?: string
          created_by?: string | null
          data?: NonNullable<Json>
          id: string
          imported_at?: string | null
          name?: string | null
          project_id: string
          status?: string | null
          updated_at?: string
          version?: number | null
        }
        Update: {
          created_at?: string
          created_by?: string | null
          data?: NonNullable<Json>
          id?: string
          imported_at?: string | null
          name?: string | null
          project_id?: string
          status?: string | null
          updated_at?: string
          version?: number | null
        }
        Relationships: []
      }
      analytic_compositions: {
        Row: {
          code: string | null
          created_at: string
          created_by: string | null
          data: NonNullable<Json>
          id: string
          project_id: string
          updated_at: string
        }
        ComputedFields: never
        Insert: {
          code?: string | null
          created_at?: string
          created_by?: string | null
          data?: NonNullable<Json>
          id: string
          project_id: string
          updated_at?: string
        }
        Update: {
          code?: string | null
          created_at?: string
          created_by?: string | null
          data?: NonNullable<Json>
          id?: string
          project_id?: string
          updated_at?: string
        }
        Relationships: []
      }
      audit_logs: {
        Row: {
          action: string | null
          created_at: string
          created_by: string | null
          data: NonNullable<Json>
          entity_id: string | null
          entity_type: string | null
          id: string
          occurred_at: string | null
          project_id: string
          updated_at: string
          user_id: string | null
        }
        ComputedFields: never
        Insert: {
          action?: string | null
          created_at?: string
          created_by?: string | null
          data?: NonNullable<Json>
          entity_id?: string | null
          entity_type?: string | null
          id: string
          occurred_at?: string | null
          project_id: string
          updated_at?: string
          user_id?: string | null
        }
        Update: {
          action?: string | null
          created_at?: string
          created_by?: string | null
          data?: NonNullable<Json>
          entity_id?: string | null
          entity_type?: string | null
          id?: string
          occurred_at?: string | null
          project_id?: string
          updated_at?: string
          user_id?: string | null
        }
        Relationships: []
      }
      budget_items: {
        Row: {
          additive_id: string | null
          code: string | null
          created_at: string
          created_by: string | null
          data: NonNullable<Json>
          id: string
          item: string | null
          project_id: string
          source: string | null
          task_id: string | null
          updated_at: string
        }
        ComputedFields: never
        Insert: {
          additive_id?: string | null
          code?: string | null
          created_at?: string
          created_by?: string | null
          data?: NonNullable<Json>
          id: string
          item?: string | null
          project_id: string
          source?: string | null
          task_id?: string | null
          updated_at?: string
        }
        Update: {
          additive_id?: string | null
          code?: string | null
          created_at?: string
          created_by?: string | null
          data?: NonNullable<Json>
          id?: string
          item?: string | null
          project_id?: string
          source?: string | null
          task_id?: string | null
          updated_at?: string
        }
        Relationships: []
      }
      daily_report_fiscal_notes: {
        Row: {
          author_id: string
          created_at: string
          id: string
          note: string
          photos: NonNullable<Json>
          project_id: string
          report_date: string
          updated_at: string
        }
        ComputedFields: never
        Insert: {
          author_id?: string
          created_at?: string
          id?: string
          note?: string
          photos?: NonNullable<Json>
          project_id: string
          report_date: string
          updated_at?: string
        }
        Update: {
          author_id?: string
          created_at?: string
          id?: string
          note?: string
          photos?: NonNullable<Json>
          project_id?: string
          report_date?: string
          updated_at?: string
        }
        Relationships: [
          {
            foreignKeyName: "daily_report_fiscal_notes_project_id_fkey"
            columns: ["project_id"]
            isOneToOne: false
            referencedRelation: "projects"
            referencedColumns: ["id"]
          },
        ]
      }
      daily_report_revisions: {
        Row: {
          changed_at: string
          changed_by: string | null
          data: NonNullable<Json>
          id: number
          operation: string
          project_id: string
          report_date: string
          report_id: string
        }
        ComputedFields: never
        Insert: {
          changed_at?: string
          changed_by?: string | null
          data: NonNullable<Json>
          id?: never
          operation: string
          project_id: string
          report_date: string
          report_id: string
        }
        Update: {
          changed_at?: string
          changed_by?: string | null
          data?: NonNullable<Json>
          id?: never
          operation?: string
          project_id?: string
          report_date?: string
          report_id?: string
        }
        Relationships: [
          {
            foreignKeyName: "daily_report_revisions_project_id_fkey"
            columns: ["project_id"]
            isOneToOne: false
            referencedRelation: "projects"
            referencedColumns: ["id"]
          },
        ]
      }
      daily_reports: {
        Row: {
          created_at: string
          created_by: string | null
          data: NonNullable<Json>
          id: string
          project_id: string
          report_date: string
          updated_at: string
        }
        ComputedFields: never
        Insert: {
          created_at?: string
          created_by?: string | null
          data?: NonNullable<Json>
          id: string
          project_id: string
          report_date: string
          updated_at?: string
        }
        Update: {
          created_at?: string
          created_by?: string | null
          data?: NonNullable<Json>
          id?: string
          project_id?: string
          report_date?: string
          updated_at?: string
        }
        Relationships: [
          {
            foreignKeyName: "daily_reports_project_id_fkey"
            columns: ["project_id"]
            isOneToOne: false
            referencedRelation: "projects"
            referencedColumns: ["id"]
          },
        ]
      }
      eap_chapters: {
        Row: {
          created_at: string
          created_by: string | null
          data: NonNullable<Json>
          id: string
          name: string | null
          order_index: number
          parent_id: string | null
          project_id: string
          updated_at: string
        }
        ComputedFields: never
        Insert: {
          created_at?: string
          created_by?: string | null
          data?: NonNullable<Json>
          id: string
          name?: string | null
          order_index?: number
          parent_id?: string | null
          project_id: string
          updated_at?: string
        }
        Update: {
          created_at?: string
          created_by?: string | null
          data?: NonNullable<Json>
          id?: string
          name?: string | null
          order_index?: number
          parent_id?: string | null
          project_id?: string
          updated_at?: string
        }
        Relationships: []
      }
      execution_history_recovery: {
        Row: {
          after_data: Json | null
          before_data: Json | null
          id: number
          occurred_at: string
          operation: string
          project_id: string
          record_id: string
          table_name: string
          transaction_id: number
          user_id: string
        }
        ComputedFields: never
        Insert: {
          after_data?: Json | null
          before_data?: Json | null
          id?: never
          occurred_at?: string
          operation: string
          project_id: string
          record_id: string
          table_name: string
          transaction_id?: number
          user_id?: string
        }
        Update: {
          after_data?: Json | null
          before_data?: Json | null
          id?: never
          occurred_at?: string
          operation?: string
          project_id?: string
          record_id?: string
          table_name?: string
          transaction_id?: number
          user_id?: string
        }
        Relationships: [
          {
            foreignKeyName: "execution_history_recovery_project_id_fkey"
            columns: ["project_id"]
            isOneToOne: false
            referencedRelation: "projects"
            referencedColumns: ["id"]
          },
        ]
      }
      material_comparisons: {
        Row: {
          created_at: string
          created_by: string | null
          data: NonNullable<Json>
          id: string
          name: string | null
          project_id: string
          status: string | null
          updated_at: string
        }
        ComputedFields: never
        Insert: {
          created_at?: string
          created_by?: string | null
          data?: NonNullable<Json>
          id: string
          name?: string | null
          project_id: string
          status?: string | null
          updated_at?: string
        }
        Update: {
          created_at?: string
          created_by?: string | null
          data?: NonNullable<Json>
          id?: string
          name?: string | null
          project_id?: string
          status?: string | null
          updated_at?: string
        }
        Relationships: []
      }
      material_price_history: {
        Row: {
          created_at: string
          created_by: string | null
          data: NonNullable<Json>
          id: string
          item_key: string | null
          project_id: string
          updated_at: string
        }
        ComputedFields: never
        Insert: {
          created_at?: string
          created_by?: string | null
          data?: NonNullable<Json>
          id: string
          item_key?: string | null
          project_id: string
          updated_at?: string
        }
        Update: {
          created_at?: string
          created_by?: string | null
          data?: NonNullable<Json>
          id?: string
          item_key?: string | null
          project_id?: string
          updated_at?: string
        }
        Relationships: []
      }
      measurement_operational_receipts: {
        Row: {
          actor_id: string
          created_at: string
          operation_id: string
          project_id: string
          request_hash: string
          result: NonNullable<Json>
          revision: number
        }
        ComputedFields: never
        Insert: {
          actor_id: string
          created_at?: string
          operation_id: string
          project_id: string
          request_hash: string
          result: NonNullable<Json>
          revision: number
        }
        Update: {
          actor_id?: string
          created_at?: string
          operation_id?: string
          project_id?: string
          request_hash?: string
          result?: NonNullable<Json>
          revision?: number
        }
        Relationships: [
          {
            foreignKeyName: "measurement_operational_receipts_project_id_fkey"
            columns: ["project_id"]
            isOneToOne: false
            referencedRelation: "measurement_workspaces"
            referencedColumns: ["project_id"]
          },
        ]
      }
      measurement_workspace_backups: {
        Row: {
          created_at: string
          manifest: NonNullable<Json>
          project_id: string
          source: NonNullable<Json>
        }
        ComputedFields: never
        Insert: {
          created_at?: string
          manifest: NonNullable<Json>
          project_id: string
          source: NonNullable<Json>
        }
        Update: {
          created_at?: string
          manifest?: NonNullable<Json>
          project_id?: string
          source?: NonNullable<Json>
        }
        Relationships: [
          {
            foreignKeyName: "measurement_workspace_backups_project_id_fkey"
            columns: ["project_id"]
            isOneToOne: true
            referencedRelation: "projects"
            referencedColumns: ["id"]
          },
        ]
      }
      measurement_workspace_compacted_receipts: {
        Row: {
          actor_id: string
          compacted_at: string
          operation_id: string
          project_id: string
          request_hash: string
          revision: number
        }
        ComputedFields: never
        Insert: {
          actor_id: string
          compacted_at?: string
          operation_id: string
          project_id: string
          request_hash: string
          revision: number
        }
        Update: {
          actor_id?: string
          compacted_at?: string
          operation_id?: string
          project_id?: string
          request_hash?: string
          revision?: number
        }
        Relationships: [
          {
            foreignKeyName: "measurement_workspace_compacted_receipts_project_id_fkey"
            columns: ["project_id"]
            isOneToOne: false
            referencedRelation: "measurement_workspaces"
            referencedColumns: ["project_id"]
          },
        ]
      }
      measurement_workspace_entry_state: {
        Row: {
          audit_digest: string
          core_hash: string
          entries: NonNullable<Json>
          period_details: Json | null
          period_details_hash: string | null
          periods: NonNullable<Json>
          plans: NonNullable<Json>
          project_id: string
          revision: number
          services: NonNullable<Json>
          state_hash: string
        }
        ComputedFields: never
        Insert: {
          audit_digest: string
          core_hash: string
          entries: NonNullable<Json>
          period_details?: Json | null
          period_details_hash?: string | null
          periods: NonNullable<Json>
          plans: NonNullable<Json>
          project_id: string
          revision: number
          services: NonNullable<Json>
          state_hash: string
        }
        Update: {
          audit_digest?: string
          core_hash?: string
          entries?: NonNullable<Json>
          period_details?: Json | null
          period_details_hash?: string | null
          periods?: NonNullable<Json>
          plans?: NonNullable<Json>
          project_id?: string
          revision?: number
          services?: NonNullable<Json>
          state_hash?: string
        }
        Relationships: [
          {
            foreignKeyName: "measurement_workspace_entry_state_project_id_fkey"
            columns: ["project_id"]
            isOneToOne: true
            referencedRelation: "measurement_workspaces"
            referencedColumns: ["project_id"]
          },
        ]
      }
      measurement_workspace_events: {
        Row: {
          actor_id: string
          after_data: NonNullable<Json>
          before_data: NonNullable<Json>
          created_at: string
          operation_id: string
          project_id: string
          request_hash: string
          revision: number
        }
        ComputedFields: never
        Insert: {
          actor_id: string
          after_data: NonNullable<Json>
          before_data: NonNullable<Json>
          created_at?: string
          operation_id: string
          project_id: string
          request_hash: string
          revision: number
        }
        Update: {
          actor_id?: string
          after_data?: NonNullable<Json>
          before_data?: NonNullable<Json>
          created_at?: string
          operation_id?: string
          project_id?: string
          request_hash?: string
          revision?: number
        }
        Relationships: [
          {
            foreignKeyName: "measurement_workspace_events_project_id_fkey"
            columns: ["project_id"]
            isOneToOne: false
            referencedRelation: "measurement_workspaces"
            referencedColumns: ["project_id"]
          },
        ]
      }
      measurement_workspace_versions: {
        Row: {
          project_id: string
          revision: number
        }
        ComputedFields: never
        Insert: {
          project_id: string
          revision: number
        }
        Update: {
          project_id?: string
          revision?: number
        }
        Relationships: [
          {
            foreignKeyName: "measurement_workspace_versions_project_id_fkey"
            columns: ["project_id"]
            isOneToOne: true
            referencedRelation: "measurement_workspaces"
            referencedColumns: ["project_id"]
          },
        ]
      }
      measurement_workspaces: {
        Row: {
          data: NonNullable<Json>
          project_id: string
          revision: number
          updated_at: string
          updated_by: string | null
        }
        ComputedFields: never
        Insert: {
          data: NonNullable<Json>
          project_id: string
          revision: number
          updated_at?: string
          updated_by?: string | null
        }
        Update: {
          data?: NonNullable<Json>
          project_id?: string
          revision?: number
          updated_at?: string
          updated_by?: string | null
        }
        Relationships: [
          {
            foreignKeyName: "measurement_workspaces_project_id_fkey"
            columns: ["project_id"]
            isOneToOne: true
            referencedRelation: "projects"
            referencedColumns: ["id"]
          },
        ]
      }
      measurements: {
        Row: {
          created_at: string
          created_by: string | null
          data: NonNullable<Json>
          end_date: string | null
          id: string
          issue_date: string | null
          number: number | null
          project_id: string
          start_date: string | null
          status: string | null
          updated_at: string
        }
        ComputedFields: never
        Insert: {
          created_at?: string
          created_by?: string | null
          data?: NonNullable<Json>
          end_date?: string | null
          id: string
          issue_date?: string | null
          number?: number | null
          project_id: string
          start_date?: string | null
          status?: string | null
          updated_at?: string
        }
        Update: {
          created_at?: string
          created_by?: string | null
          data?: NonNullable<Json>
          end_date?: string | null
          id?: string
          issue_date?: string | null
          number?: number | null
          project_id?: string
          start_date?: string | null
          status?: string | null
          updated_at?: string
        }
        Relationships: []
      }
      organization_members: {
        Row: {
          created_at: string
          id: string
          invited_email: string | null
          organization_id: string
          role: Database["public"]["Enums"]["org_role"]
          status: Database["public"]["Enums"]["member_status"]
          updated_at: string
          user_id: string
        }
        ComputedFields: never
        Insert: {
          created_at?: string
          id?: string
          invited_email?: string | null
          organization_id: string
          role?: Database["public"]["Enums"]["org_role"]
          status?: Database["public"]["Enums"]["member_status"]
          updated_at?: string
          user_id: string
        }
        Update: {
          created_at?: string
          id?: string
          invited_email?: string | null
          organization_id?: string
          role?: Database["public"]["Enums"]["org_role"]
          status?: Database["public"]["Enums"]["member_status"]
          updated_at?: string
          user_id?: string
        }
        Relationships: [
          {
            foreignKeyName: "organization_members_organization_id_fkey"
            columns: ["organization_id"]
            isOneToOne: false
            referencedRelation: "organizations"
            referencedColumns: ["id"]
          },
        ]
      }
      organizations: {
        Row: {
          cnpj: string | null
          created_at: string
          id: string
          name: string
          updated_at: string
        }
        ComputedFields: never
        Insert: {
          cnpj?: string | null
          created_at?: string
          id?: string
          name: string
          updated_at?: string
        }
        Update: {
          cnpj?: string | null
          created_at?: string
          id?: string
          name?: string
          updated_at?: string
        }
        Relationships: []
      }
      production_capture_receipts: {
        Row: {
          capture_id: string
          created_by: string
          deleted_logs: NonNullable<Json>
          logs: NonNullable<Json>
          measures: NonNullable<Json>
          plan_id: string
          project_id: string
          project_updated_at: string
          request_hash: string
          revision: number
          scales: NonNullable<Json>
        }
        ComputedFields: never
        Insert: {
          capture_id: string
          created_by?: string
          deleted_logs: NonNullable<Json>
          logs: NonNullable<Json>
          measures: NonNullable<Json>
          plan_id: string
          project_id: string
          project_updated_at: string
          request_hash: string
          revision: number
          scales: NonNullable<Json>
        }
        Update: {
          capture_id?: string
          created_by?: string
          deleted_logs?: NonNullable<Json>
          logs?: NonNullable<Json>
          measures?: NonNullable<Json>
          plan_id?: string
          project_id?: string
          project_updated_at?: string
          request_hash?: string
          revision?: number
          scales?: NonNullable<Json>
        }
        Relationships: [
          {
            foreignKeyName: "production_capture_receipts_plan_id_fkey"
            columns: ["plan_id"]
            isOneToOne: false
            referencedRelation: "takeoff_plans"
            referencedColumns: ["id"]
          },
          {
            foreignKeyName: "production_capture_receipts_project_id_fkey"
            columns: ["project_id"]
            isOneToOne: false
            referencedRelation: "projects"
            referencedColumns: ["id"]
          },
        ]
      }
      profiles: {
        Row: {
          created_at: string
          email: string | null
          id: string
          name: string | null
          updated_at: string
          user_id: string
        }
        ComputedFields: never
        Insert: {
          created_at?: string
          email?: string | null
          id?: string
          name?: string | null
          updated_at?: string
          user_id: string
        }
        Update: {
          created_at?: string
          email?: string | null
          id?: string
          name?: string | null
          updated_at?: string
          user_id?: string
        }
        Relationships: []
      }
      project_history: {
        Row: {
          action: string
          after_json: Json | null
          before_json: Json | null
          created_at: string
          description: string | null
          entry_type: string
          id: string
          patch_json: Json | null
          project_id: string
          user_id: string
        }
        ComputedFields: never
        Insert: {
          action: string
          after_json?: Json | null
          before_json?: Json | null
          created_at?: string
          description?: string | null
          entry_type?: string
          id?: string
          patch_json?: Json | null
          project_id: string
          user_id: string
        }
        Update: {
          action?: string
          after_json?: Json | null
          before_json?: Json | null
          created_at?: string
          description?: string | null
          entry_type?: string
          id?: string
          patch_json?: Json | null
          project_id?: string
          user_id?: string
        }
        Relationships: [
          {
            foreignKeyName: "project_history_project_id_fkey"
            columns: ["project_id"]
            isOneToOne: false
            referencedRelation: "projects"
            referencedColumns: ["id"]
          },
        ]
      }
      project_operation_receipts: {
        Row: {
          actor_id: string
          created_at: string
          operation_id: string
          project_id: string
          request: NonNullable<Json>
        }
        ComputedFields: never
        Insert: {
          actor_id: string
          created_at?: string
          operation_id: string
          project_id: string
          request: NonNullable<Json>
        }
        Update: {
          actor_id?: string
          created_at?: string
          operation_id?: string
          project_id?: string
          request?: NonNullable<Json>
        }
        Relationships: [
          {
            foreignKeyName: "project_operation_receipts_project_id_fkey"
            columns: ["project_id"]
            isOneToOne: false
            referencedRelation: "projects"
            referencedColumns: ["id"]
          },
        ]
      }
      projects: {
        Row: {
          created_at: string
          data_json: NonNullable<Json>
          id: string
          name: string
          organization_id: string
          updated_at: string
          warehouse_updated_at: string
          warehouse_version: number
        }
        ComputedFields: never
        Insert: {
          created_at?: string
          data_json?: NonNullable<Json>
          id?: string
          name: string
          organization_id: string
          updated_at?: string
          warehouse_updated_at?: string
          warehouse_version?: number
        }
        Update: {
          created_at?: string
          data_json?: NonNullable<Json>
          id?: string
          name?: string
          organization_id?: string
          updated_at?: string
          warehouse_updated_at?: string
          warehouse_version?: number
        }
        Relationships: [
          {
            foreignKeyName: "projects_organization_id_fkey"
            columns: ["organization_id"]
            isOneToOne: false
            referencedRelation: "organizations"
            referencedColumns: ["id"]
          },
        ]
      }
      stock_movements: {
        Row: {
          created_at: string
          created_by: string | null
          data: NonNullable<Json>
          id: string
          item_key: string | null
          movement_type: string | null
          occurred_at: string | null
          project_id: string
          updated_at: string
        }
        ComputedFields: never
        Insert: {
          created_at?: string
          created_by?: string | null
          data?: NonNullable<Json>
          id: string
          item_key?: string | null
          movement_type?: string | null
          occurred_at?: string | null
          project_id: string
          updated_at?: string
        }
        Update: {
          created_at?: string
          created_by?: string | null
          data?: NonNullable<Json>
          id?: string
          item_key?: string | null
          movement_type?: string | null
          occurred_at?: string | null
          project_id?: string
          updated_at?: string
        }
        Relationships: []
      }
      subcontracts: {
        Row: {
          contract_date: string | null
          contracted_value: number | null
          contractor_name: string | null
          created_at: string
          created_by: string | null
          data: NonNullable<Json>
          id: string
          name: string | null
          project_id: string
          status: string
          updated_at: string
        }
        ComputedFields: never
        Insert: {
          contract_date?: string | null
          contracted_value?: number | null
          contractor_name?: string | null
          created_at?: string
          created_by?: string | null
          data?: NonNullable<Json>
          id: string
          name?: string | null
          project_id: string
          status?: string
          updated_at?: string
        }
        Update: {
          contract_date?: string | null
          contracted_value?: number | null
          contractor_name?: string | null
          created_at?: string
          created_by?: string | null
          data?: NonNullable<Json>
          id?: string
          name?: string | null
          project_id?: string
          status?: string
          updated_at?: string
        }
        Relationships: [
          {
            foreignKeyName: "subcontracts_project_id_fkey"
            columns: ["project_id"]
            isOneToOne: false
            referencedRelation: "projects"
            referencedColumns: ["id"]
          },
        ]
      }
      takeoff_plans: {
        Row: {
          building: string | null
          chapter_id: string | null
          created_at: string
          created_by: string
          deleted_at: string | null
          file_path: string
          floor: string
          id: string
          kind: string
          measures: NonNullable<Json>
          name: string
          project_id: string
          revision: number
          scales: NonNullable<Json>
          updated_at: string
        }
        ComputedFields: never
        Insert: {
          building?: string | null
          chapter_id?: string | null
          created_at?: string
          created_by?: string
          deleted_at?: string | null
          file_path: string
          floor?: string
          id: string
          kind: string
          measures?: NonNullable<Json>
          name: string
          project_id: string
          revision?: number
          scales?: NonNullable<Json>
          updated_at?: string
        }
        Update: {
          building?: string | null
          chapter_id?: string | null
          created_at?: string
          created_by?: string
          deleted_at?: string | null
          file_path?: string
          floor?: string
          id?: string
          kind?: string
          measures?: NonNullable<Json>
          name?: string
          project_id?: string
          revision?: number
          scales?: NonNullable<Json>
          updated_at?: string
        }
        Relationships: [
          {
            foreignKeyName: "takeoff_plans_project_id_fkey"
            columns: ["project_id"]
            isOneToOne: false
            referencedRelation: "projects"
            referencedColumns: ["id"]
          },
        ]
      }
      task_daily_logs: {
        Row: {
          created_at: string
          created_by: string | null
          data: NonNullable<Json>
          id: string
          log_date: string | null
          project_id: string
          task_id: string
          updated_at: string
        }
        ComputedFields: never
        Insert: {
          created_at?: string
          created_by?: string | null
          data?: NonNullable<Json>
          id: string
          log_date?: string | null
          project_id: string
          task_id: string
          updated_at?: string
        }
        Update: {
          created_at?: string
          created_by?: string | null
          data?: NonNullable<Json>
          id?: string
          log_date?: string | null
          project_id?: string
          task_id?: string
          updated_at?: string
        }
        Relationships: [
          {
            foreignKeyName: "task_daily_logs_project_id_fkey"
            columns: ["project_id"]
            isOneToOne: false
            referencedRelation: "projects"
            referencedColumns: ["id"]
          },
          {
            foreignKeyName: "task_daily_logs_same_project_task"
            columns: ["project_id", "task_id"]
            isOneToOne: false
            referencedRelation: "tasks"
            referencedColumns: ["project_id", "id"]
          },
          {
            foreignKeyName: "task_daily_logs_task_identity_fk"
            columns: ["project_id", "task_id"]
            isOneToOne: false
            referencedRelation: "tasks"
            referencedColumns: ["project_id", "id"]
          },
        ]
      }
      tasks: {
        Row: {
          chapter_id: string
          created_at: string
          created_by: string | null
          data: NonNullable<Json>
          duration_days: number | null
          id: string
          name: string | null
          order_index: number
          parent_task_id: string | null
          percent_complete: number | null
          project_id: string
          start_date: string | null
          updated_at: string
        }
        ComputedFields: never
        Insert: {
          chapter_id: string
          created_at?: string
          created_by?: string | null
          data?: NonNullable<Json>
          duration_days?: number | null
          id: string
          name?: string | null
          order_index?: number
          parent_task_id?: string | null
          percent_complete?: number | null
          project_id: string
          start_date?: string | null
          updated_at?: string
        }
        Update: {
          chapter_id?: string
          created_at?: string
          created_by?: string | null
          data?: NonNullable<Json>
          duration_days?: number | null
          id?: string
          name?: string | null
          order_index?: number
          parent_task_id?: string | null
          percent_complete?: number | null
          project_id?: string
          start_date?: string | null
          updated_at?: string
        }
        Relationships: []
      }
      warehouse_custody: {
        Row: {
          created_at: string
          created_by: string | null
          data: NonNullable<Json>
          id: string
          project_id: string
          updated_at: string
        }
        ComputedFields: never
        Insert: {
          created_at?: string
          created_by?: string | null
          data?: NonNullable<Json>
          id: string
          project_id: string
          updated_at?: string
        }
        Update: {
          created_at?: string
          created_by?: string | null
          data?: NonNullable<Json>
          id?: string
          project_id?: string
          updated_at?: string
        }
        Relationships: [
          {
            foreignKeyName: "warehouse_custody_project_id_fkey"
            columns: ["project_id"]
            isOneToOne: false
            referencedRelation: "projects"
            referencedColumns: ["id"]
          },
        ]
      }
      warehouse_movements: {
        Row: {
          created_at: string
          created_by: string | null
          data: NonNullable<Json>
          id: string
          occurred_at: string | null
          project_id: string
          updated_at: string
        }
        ComputedFields: never
        Insert: {
          created_at?: string
          created_by?: string | null
          data?: NonNullable<Json>
          id: string
          occurred_at?: string | null
          project_id: string
          updated_at?: string
        }
        Update: {
          created_at?: string
          created_by?: string | null
          data?: NonNullable<Json>
          id?: string
          occurred_at?: string | null
          project_id?: string
          updated_at?: string
        }
        Relationships: [
          {
            foreignKeyName: "warehouse_movements_project_id_fkey"
            columns: ["project_id"]
            isOneToOne: false
            referencedRelation: "projects"
            referencedColumns: ["id"]
          },
        ]
      }
      warehouse_operation_commits: {
        Row: {
          created_at: string
          created_by: string
          id: string
          operation_key: string
          operation_type: string
          project_id: string
          requisition_id: string
          result: NonNullable<Json>
        }
        ComputedFields: never
        Insert: {
          created_at?: string
          created_by: string
          id?: string
          operation_key: string
          operation_type: string
          project_id: string
          requisition_id: string
          result?: NonNullable<Json>
        }
        Update: {
          created_at?: string
          created_by?: string
          id?: string
          operation_key?: string
          operation_type?: string
          project_id?: string
          requisition_id?: string
          result?: NonNullable<Json>
        }
        Relationships: [
          {
            foreignKeyName: "warehouse_operation_commits_project_id_fkey"
            columns: ["project_id"]
            isOneToOne: false
            referencedRelation: "projects"
            referencedColumns: ["id"]
          },
        ]
      }
      warehouse_project_state: {
        Row: {
          independent: boolean
          project_id: string
          state_json: NonNullable<Json>
          warehouse_updated_at: string
          warehouse_version: number
        }
        ComputedFields: never
        Insert: {
          independent?: boolean
          project_id: string
          state_json?: NonNullable<Json>
          warehouse_updated_at?: string
          warehouse_version?: number
        }
        Update: {
          independent?: boolean
          project_id?: string
          state_json?: NonNullable<Json>
          warehouse_updated_at?: string
          warehouse_version?: number
        }
        Relationships: [
          {
            foreignKeyName: "warehouse_project_state_project_id_fkey"
            columns: ["project_id"]
            isOneToOne: true
            referencedRelation: "projects"
            referencedColumns: ["id"]
          },
        ]
      }
      warehouse_requisitions: {
        Row: {
          created_at: string
          created_by: string | null
          data: NonNullable<Json>
          id: string
          project_id: string
          updated_at: string
        }
        ComputedFields: never
        Insert: {
          created_at?: string
          created_by?: string | null
          data?: NonNullable<Json>
          id: string
          project_id: string
          updated_at?: string
        }
        Update: {
          created_at?: string
          created_by?: string | null
          data?: NonNullable<Json>
          id?: string
          project_id?: string
          updated_at?: string
        }
        Relationships: [
          {
            foreignKeyName: "warehouse_requisitions_project_id_fkey"
            columns: ["project_id"]
            isOneToOne: false
            referencedRelation: "projects"
            referencedColumns: ["id"]
          },
        ]
      }
      warehouse_scoped_commits: {
        Row: {
          created_at: string
          created_by: string
          domain: string
          id: string
          operation_key: string
          project_id: string
          result: NonNullable<Json>
        }
        ComputedFields: never
        Insert: {
          created_at?: string
          created_by: string
          domain: string
          id?: string
          operation_key: string
          project_id: string
          result: NonNullable<Json>
        }
        Update: {
          created_at?: string
          created_by?: string
          domain?: string
          id?: string
          operation_key?: string
          project_id?: string
          result?: NonNullable<Json>
        }
        Relationships: [
          {
            foreignKeyName: "warehouse_scoped_commits_project_id_fkey"
            columns: ["project_id"]
            isOneToOne: false
            referencedRelation: "projects"
            referencedColumns: ["id"]
          },
        ]
      }
    }
    Views: {
      warehouse_custody_summary: {
        Row: {
          due_date: string | null
          equipment_statuses: Json | null
          id: string | null
          project_id: string | null
          returned_at: string | null
          status: string | null
        }
        ComputedFields: never
        Insert: {
          due_date?: never
          equipment_statuses?: never
          id?: string | null
          project_id?: string | null
          returned_at?: never
          status?: never
        }
        Update: {
          due_date?: never
          equipment_statuses?: never
          id?: string | null
          project_id?: string | null
          returned_at?: never
          status?: never
        }
        Relationships: [
          {
            foreignKeyName: "warehouse_custody_project_id_fkey"
            columns: ["project_id"]
            isOneToOne: false
            referencedRelation: "projects"
            referencedColumns: ["id"]
          },
        ]
      }
    }
    Functions: {
      backfill_tasks_recursive: {
        Args: {
          _chapter_id: string
          _parent_task_id: string
          _project_id: string
          _tasks: Json
        }
        Returns: undefined
      }
      begin_measurement_operational_backup: {
        Args: { p_expected_revision: number; p_project_id: string }
        Returns: Json
      }
      capture_geometry_value: {
        Args: { p_measure: Json; p_scale: number }
        Returns: number
      }
      check_production_deletions: {
        Args: {
          p_expected_updated_at: string
          p_logs_delete: Json
          p_project_id: string
          p_tasks_delete: Json
        }
        Returns: boolean
      }
      check_warehouse_withdrawal_availability: {
        Args: { p_items: Json; p_project_id: string }
        Returns: Json
      }
      checkpoint_measurement_workspace:
        | { Args: { p_project_id: string }; Returns: boolean }
        | {
            Args: {
              p_expected_data_md5: string
              p_expected_revision: number
              p_project_id: string
            }
            Returns: Json
          }
      clear_independent_warehouse_owner: {
        Args: { p_project_id: string }
        Returns: undefined
      }
      commit_measurement_command_v2: {
        Args: {
          p_command: Json
          p_expected_revision: number
          p_project_id: string
        }
        Returns: Json
      }
      commit_measurement_lifecycle: {
        Args: {
          p_expected_revision: number
          p_patch: Json
          p_project_id: string
        }
        Returns: Json
      }
      commit_measurement_operation_v2: {
        Args: { p_operation: Json; p_project_id: string }
        Returns: Json
      }
      commit_measurement_workspace: {
        Args: {
          p_candidate: Json
          p_expected_revision: number
          p_project_id: string
        }
        Returns: Json
      }
      commit_production_capture: {
        Args: {
          p_audit_insert: Json
          p_capture_id?: string
          p_chapters_delete: Json
          p_chapters_upsert: Json
          p_data: Json
          p_expected_updated_at: string
          p_logs_delete: Json
          p_logs_upsert: Json
          p_measures: Json
          p_name: string
          p_organization_id: string
          p_plan_id: string
          p_plan_revision: number
          p_project_id: string
          p_scales: Json
          p_tasks_delete: Json
          p_tasks_upsert: Json
        }
        Returns: Json
      }
      commit_project_fields: {
        Args: {
          p_operation_id: string
          p_organization_id: string
          p_project_id: string
          p_request: Json
        }
        Returns: Json
      }
      commit_warehouse_adjustment: {
        Args: {
          p_changes: Json
          p_expected_warehouse_version: number
          p_operation_key: string
          p_project_id: string
        }
        Returns: Json
      }
      commit_warehouse_adjustment_v2: {
        Args: {
          p_changes: Json
          p_expected_warehouse_version: number
          p_operation_key: string
          p_project_id: string
        }
        Returns: Json
      }
      commit_warehouse_catalog: {
        Args: {
          p_changes: Json
          p_expected_warehouse_version: number
          p_operation_key: string
          p_project_id: string
        }
        Returns: Json
      }
      commit_warehouse_catalog_v2: {
        Args: {
          p_changes: Json
          p_expected_warehouse_version: number
          p_operation_key: string
          p_project_id: string
        }
        Returns: Json
      }
      commit_warehouse_custody: {
        Args: {
          p_changes: Json
          p_expected_warehouse_version: number
          p_operation_key: string
          p_project_id: string
        }
        Returns: Json
      }
      commit_warehouse_custody_v2: {
        Args: {
          p_changes: Json
          p_expected_warehouse_version: number
          p_operation_key: string
          p_project_id: string
        }
        Returns: Json
      }
      commit_warehouse_inventory: {
        Args: {
          p_changes: Json
          p_expected_warehouse_version: number
          p_operation_key: string
          p_project_id: string
        }
        Returns: Json
      }
      commit_warehouse_inventory_v2: {
        Args: {
          p_changes: Json
          p_expected_warehouse_version: number
          p_operation_key: string
          p_project_id: string
        }
        Returns: Json
      }
      commit_warehouse_operation: {
        Args: {
          p_audit_logs?: Json
          p_delete_movement_ids?: Json
          p_expected_requisition?: Json
          p_operation_key: string
          p_operation_type: string
          p_project_id: string
          p_requisition?: Json
          p_requisition_id: string
          p_upsert_movements?: Json
        }
        Returns: Json
      }
      commit_warehouse_receipt: {
        Args: {
          p_changes: Json
          p_expected_warehouse_version: number
          p_operation_key: string
          p_project_id: string
        }
        Returns: Json
      }
      commit_warehouse_receipt_v2: {
        Args: {
          p_changes: Json
          p_expected_warehouse_version: number
          p_operation_key: string
          p_project_id: string
        }
        Returns: Json
      }
      commit_warehouse_requisition_adjustment: {
        Args: {
          p_audit_logs?: Json
          p_delete_movement_ids?: Json
          p_expected_requisition?: Json
          p_operation_key: string
          p_operation_type: string
          p_project_id: string
          p_requisition?: Json
          p_requisition_id: string
          p_upsert_movements?: Json
        }
        Returns: Json
      }
      commit_warehouse_requisition_v2: {
        Args: { p_operation_key: string; p_project_id: string; p_request: Json }
        Returns: Json
      }
      commit_warehouse_supplement_correction: {
        Args: {
          p_audit_logs?: Json
          p_delete_movement_ids?: Json
          p_expected_requisition?: Json
          p_operation_key: string
          p_project_id: string
          p_requisition?: Json
          p_requisition_id: string
          p_supplement_id: string
          p_upsert_movements?: Json
        }
        Returns: Json
      }
      compact_measurement_history: {
        Args: {
          p_expected_data_md5: string
          p_expected_revision: number
          p_project_id: string
        }
        Returns: Json
      }
      compact_measurement_quantity_history: {
        Args: {
          p_expected_data_md5: string
          p_expected_revision: number
          p_project_id: string
        }
        Returns: Json
      }
      convert_measurement_operational_workspace: {
        Args: {
          p_checksum: string
          p_expected_revision: number
          p_project_id: string
        }
        Returns: Json
      }
      convert_measurement_operational_workspace_snapshot: {
        Args: {
          p_checksum: string
          p_expected_revision: number
          p_project_id: string
        }
        Returns: Json
      }
      copy_measurement_operational_backup_page: {
        Args: {
          p_after_key?: string
          p_checksum: string
          p_expected_revision: number
          p_kind: string
          p_max_bytes?: number
          p_project_id: string
        }
        Returns: Json
      }
      digest_measurement_operational_backup_page: {
        Args: { p_checksum: string; p_max_bytes?: number; p_project_id: string }
        Returns: Json
      }
      duplicate_project: {
        Args: {
          p_new_name: string
          p_organization_id: string
          p_source_id: string
        }
        Returns: string
      }
      execution_detail_partial: { Args: { p_detail: Json }; Returns: number }
      export_measurement_operational_backup: {
        Args: { p_checksum: string; p_project_id: string }
        Returns: Json
      }
      export_measurement_operational_backup_rows: {
        Args: {
          p_after_key?: string
          p_checksum: string
          p_kind: string
          p_max_bytes?: number
          p_project_id: string
        }
        Returns: {
          checksum: string
          payload: string
          record_key: string
        }[]
      }
      finish_measurement_operational_backup: {
        Args: {
          p_checksum: string
          p_expected_revision: number
          p_project_id: string
        }
        Returns: Json
      }
      fiscal_diary_projects: {
        Args: Record<PropertyKey, never>
        Returns: {
          id: string
          name: string
          updated_at: string
        }[]
      }
      fiscal_diary_report: {
        Args: { p_date: string; p_project_id: string }
        Returns: Json
      }
      get_user_org_id: { Args: { _user_id: string }; Returns: string }
      has_org_role: {
        Args: {
          _org_id: string
          _roles: Database["public"]["Enums"]["org_role"][]
          _user_id: string
        }
        Returns: boolean
      }
      is_org_member: {
        Args: { _org_id: string; _user_id: string }
        Returns: boolean
      }
      list_measurement_period_headers: {
        Args: { p_project_id: string }
        Returns: Json
      }
      list_organization_storage_objects: {
        Args: { _organization_id: string }
        Returns: {
          name: string
          owner_id: string
          size: number
        }[]
      }
      load_measurement_workspace: {
        Args: { p_project_id: string }
        Returns: Json
      }
      load_measurement_workspace_legacy: {
        Args: { p_project_id: string }
        Returns: Json
      }
      materialize_measurement_workspace: {
        Args: { p_project_id: string }
        Returns: Json
      }
      measurement_contract_total_for_period: {
        Args: {
          period_number: number
          price: number
          s: Json
          value_key: string
        }
        Returns: number
      }
      measurement_detail_quantity: { Args: { rows: Json }; Returns: number }
      measurement_fiscal_line_rows: {
        Args: { period: Json; w: Json }
        Returns: Json[]
      }
      measurement_fiscal_lines: {
        Args: { period: Json; w: Json }
        Returns: Json
      }
      measurement_geometry_quantity: {
        Args: { mark: Json; scale: number }
        Returns: number
      }
      measurement_lifecycle_hydrate_patch: {
        Args: { p_patch: Json }
        Returns: Json
      }
      measurement_money: { Args: { v: number }; Returns: number }
      measurement_service_for_period: {
        Args: { period_number: number; s: Json }
        Returns: Json
      }
      measurement_workspace_audit_digest: {
        Args: { p_audit: Json }
        Returns: string
      }
      measurement_workspace_candidate_proof: {
        Args: { p_candidate: Json }
        Returns: string
      }
      merge_concurrent_fields: {
        Args: { p_base: Json; p_current: Json; p_next: Json; p_path: string }
        Returns: Json
      }
      patch_measurement_additive_catalog: {
        Args: {
          p_expected_revision: number
          p_patch: Json
          p_project_id: string
        }
        Returns: Json
      }
      patch_measurement_bulletin_v2: {
        Args: { p_operation: Json; p_project_id: string }
        Returns: Json
      }
      patch_measurement_capture: {
        Args: {
          p_expected_revision: number
          p_patch: Json
          p_project_id: string
        }
        Returns: Json
      }
      patch_measurement_entries: {
        Args: {
          p_expected_revision: number
          p_patch: Json
          p_project_id: string
        }
        Returns: Json
      }
      patch_measurement_entries_v2: {
        Args: {
          p_expected_revision: number
          p_patch: Json
          p_project_id: string
        }
        Returns: Json
      }
      patch_measurement_plan_catalog: {
        Args: {
          p_expected_revision: number
          p_patch: Json
          p_project_id: string
        }
        Returns: Json
      }
      patch_measurement_row_deletion: {
        Args: {
          p_expected_revision: number
          p_patch: Json
          p_project_id: string
        }
        Returns: Json
      }
      prepare_measurement_operational_migration: {
        Args: { p_expected_revision: number; p_project_id: string }
        Returns: Json
      }
      prepare_storage_cleanup: {
        Args: {
          p_action: string
          p_actor_id: string
          p_organization_id: string
          p_path: string
        }
        Returns: Json
      }
      read_measurement_operation_receipts: {
        Args: {
          p_after_revision?: number
          p_operation_id?: string
          p_project_id: string
          p_through_revision?: number
        }
        Returns: Json
      }
      save_additive_planning_domain: {
        Args: {
          p_audit_insert: Json
          p_changes: Json
          p_data: Json
          p_domain: string
          p_expected_updated_at: string
          p_name: string
          p_organization_id: string
          p_project_id: string
        }
        Returns: string
      }
      save_normalized_domain: {
        Args: {
          p_audit_insert: Json
          p_changes: Json
          p_data: Json
          p_domain: string
          p_expected_updated_at: string
          p_name: string
          p_organization_id: string
          p_project_id: string
        }
        Returns: string
      }
      save_planning_domain: {
        Args: {
          p_audit_insert: Json
          p_chapters_delete: Json
          p_chapters_upsert: Json
          p_data: Json
          p_expected_updated_at: string
          p_logs_delete: Json
          p_logs_upsert: Json
          p_name: string
          p_organization_id: string
          p_project_id: string
          p_tasks_delete: Json
          p_tasks_upsert: Json
        }
        Returns: string
      }
      save_production_domain: {
        Args: {
          p_audit_insert: Json
          p_chapters_delete: Json
          p_chapters_upsert: Json
          p_data: Json
          p_expected_updated_at: string
          p_logs_delete: Json
          p_logs_upsert: Json
          p_name: string
          p_organization_id: string
          p_project_id: string
          p_tasks_delete: Json
          p_tasks_upsert: Json
        }
        Returns: string
      }
      storage_maintenance_objects: {
        Args: { p_organization_id: string }
        Returns: Json
      }
      strip_task_logs: { Args: { node: Json }; Returns: Json }
      sync_measurement_workspace_entry_state: {
        Args: { p_data: Json; p_project_id: string; p_revision: number }
        Returns: undefined
      }
      sync_measurement_workspace_entry_state_legacy: {
        Args: { p_data: Json; p_project_id: string; p_revision: number }
        Returns: undefined
      }
      update_member_name_v2: {
        Args: {
          p_expected_name: string
          p_name: string
          p_organization_id: string
          p_user_id: string
        }
        Returns: Json
      }
      validate_capture_bindings: {
        Args: { p_plan_id: string; p_project_id: string }
        Returns: undefined
      }
      validate_measurement_catalog: {
        Args: { candidate: Json; old: Json }
        Returns: undefined
      }
      validate_measurement_december_split: {
        Args: { candidate: Json; old: Json }
        Returns: undefined
      }
      validate_measurement_lifecycle: {
        Args: { candidate: Json; old: Json }
        Returns: undefined
      }
      validate_measurement_workspace: {
        Args: { candidate: Json; old: Json }
        Returns: undefined
      }
      validate_measurement_workspace_core: {
        Args: { candidate: Json; old: Json }
        Returns: undefined
      }
      validate_planning_metadata: {
        Args: { p_data: Json; p_project_id: string }
        Returns: undefined
      }
    }
    Enums: {
      member_status: "active" | "invited" | "blocked"
      org_role:
        | "owner"
        | "admin"
        | "engineer"
        | "field_user"
        | "viewer"
        | "warehouse_operator"
        | "fiscal"
    }
    CompositeTypes: {
      [_ in never]: never
    }
  }
}

type DatabaseWithoutInternals = Omit<Database, "__InternalSupabase">

type DefaultSchema = DatabaseWithoutInternals[Extract<keyof Database, "public">]

export type Tables<
  DefaultSchemaTableNameOrOptions extends
    | keyof (DefaultSchema["Tables"] & DefaultSchema["Views"])
    | { schema: keyof DatabaseWithoutInternals },
  TableName extends (DefaultSchemaTableNameOrOptions extends {
    schema: keyof DatabaseWithoutInternals
  }
    ? keyof (DatabaseWithoutInternals[DefaultSchemaTableNameOrOptions["schema"]]["Tables"] &
        DatabaseWithoutInternals[DefaultSchemaTableNameOrOptions["schema"]]["Views"])
    : never) = never,
> = DefaultSchemaTableNameOrOptions extends {
  schema: keyof DatabaseWithoutInternals
}
  ? (DatabaseWithoutInternals[DefaultSchemaTableNameOrOptions["schema"]]["Tables"] &
      DatabaseWithoutInternals[DefaultSchemaTableNameOrOptions["schema"]]["Views"])[TableName] extends {
      Row: infer R
    }
    ? R
    : never
  : DefaultSchemaTableNameOrOptions extends keyof (DefaultSchema["Tables"] &
        DefaultSchema["Views"])
    ? (DefaultSchema["Tables"] &
        DefaultSchema["Views"])[DefaultSchemaTableNameOrOptions] extends {
        Row: infer R
      }
      ? R
      : never
    : never

export type TablesInsert<
  DefaultSchemaTableNameOrOptions extends
    | keyof DefaultSchema["Tables"]
    | { schema: keyof DatabaseWithoutInternals },
  TableName extends (DefaultSchemaTableNameOrOptions extends {
    schema: keyof DatabaseWithoutInternals
  }
    ? keyof DatabaseWithoutInternals[DefaultSchemaTableNameOrOptions["schema"]]["Tables"]
    : never) = never,
> = DefaultSchemaTableNameOrOptions extends {
  schema: keyof DatabaseWithoutInternals
}
  ? DatabaseWithoutInternals[DefaultSchemaTableNameOrOptions["schema"]]["Tables"][TableName] extends {
      Insert: infer I
    }
    ? I
    : never
  : DefaultSchemaTableNameOrOptions extends keyof DefaultSchema["Tables"]
    ? DefaultSchema["Tables"][DefaultSchemaTableNameOrOptions] extends {
        Insert: infer I
      }
      ? I
      : never
    : never

export type TablesUpdate<
  DefaultSchemaTableNameOrOptions extends
    | keyof DefaultSchema["Tables"]
    | { schema: keyof DatabaseWithoutInternals },
  TableName extends (DefaultSchemaTableNameOrOptions extends {
    schema: keyof DatabaseWithoutInternals
  }
    ? keyof DatabaseWithoutInternals[DefaultSchemaTableNameOrOptions["schema"]]["Tables"]
    : never) = never,
> = DefaultSchemaTableNameOrOptions extends {
  schema: keyof DatabaseWithoutInternals
}
  ? DatabaseWithoutInternals[DefaultSchemaTableNameOrOptions["schema"]]["Tables"][TableName] extends {
      Update: infer U
    }
    ? U
    : never
  : DefaultSchemaTableNameOrOptions extends keyof DefaultSchema["Tables"]
    ? DefaultSchema["Tables"][DefaultSchemaTableNameOrOptions] extends {
        Update: infer U
      }
      ? U
      : never
    : never

export type Enums<
  DefaultSchemaEnumNameOrOptions extends
    | keyof DefaultSchema["Enums"]
    | { schema: keyof DatabaseWithoutInternals },
  EnumName extends (DefaultSchemaEnumNameOrOptions extends {
    schema: keyof DatabaseWithoutInternals
  }
    ? keyof DatabaseWithoutInternals[DefaultSchemaEnumNameOrOptions["schema"]]["Enums"]
    : never) = never,
> = DefaultSchemaEnumNameOrOptions extends {
  schema: keyof DatabaseWithoutInternals
}
  ? DatabaseWithoutInternals[DefaultSchemaEnumNameOrOptions["schema"]]["Enums"][EnumName]
  : DefaultSchemaEnumNameOrOptions extends keyof DefaultSchema["Enums"]
    ? DefaultSchema["Enums"][DefaultSchemaEnumNameOrOptions]
    : never

export type CompositeTypes<
  PublicCompositeTypeNameOrOptions extends
    | keyof DefaultSchema["CompositeTypes"]
    | { schema: keyof DatabaseWithoutInternals },
  CompositeTypeName extends (PublicCompositeTypeNameOrOptions extends {
    schema: keyof DatabaseWithoutInternals
  }
    ? keyof DatabaseWithoutInternals[PublicCompositeTypeNameOrOptions["schema"]]["CompositeTypes"]
    : never) = never,
> = PublicCompositeTypeNameOrOptions extends {
  schema: keyof DatabaseWithoutInternals
}
  ? DatabaseWithoutInternals[PublicCompositeTypeNameOrOptions["schema"]]["CompositeTypes"][CompositeTypeName]
  : PublicCompositeTypeNameOrOptions extends keyof DefaultSchema["CompositeTypes"]
    ? DefaultSchema["CompositeTypes"][PublicCompositeTypeNameOrOptions]
    : never

export const Constants = {
  public: {
    Enums: {
      member_status: ["active", "invited", "blocked"],
      org_role: [
        "owner",
        "admin",
        "engineer",
        "field_user",
        "viewer",
        "warehouse_operator",
        "fiscal",
      ],
    },
  },
} as const
