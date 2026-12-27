//! Official `rmcp` 3.17 stdio MCP server exposing LunaMPV's shared `AgentCore`.
//! Stdout is reserved strictly for newline-delimited JSON-RPC protocol frames.

use std::sync::Arc;

use rmcp::handler::server::router::tool::ToolRouter;
use rmcp::handler::server::wrapper::Parameters;
use rmcp::model::{CallToolResult, Implementation, ServerCapabilities, ServerConfig};
use rmcp::transport::stdio;
use rmcp::{ErrorData as McpError, ServerHandler, ServiceExt, tool, tool_handler, tool_router};
use serde_json::json;

use crate::agent_core::{
    AgentCore, AppResult, DebugBundleArgs, HistoryClearArgs, HistoryListArgs, PlaylistAddArgs,
    PlaylistClearArgs, PluginToggleArgs, PluginUninstallArgs, QualityShadersArgs,
    SettingsUpdateArgs, Source, TailLogsArgs,
};

fn wrap(result: AppResult) -> Result<CallToolResult, McpError> {
    Ok(match result {
        Ok(data) => CallToolResult::structured(json!({ "ok": true, "data": data })),
        // Domain errors are structured tool results so agents can read `code` and `hint` and retry.
        Err(err) => CallToolResult::structured_error(err.to_json()),
    })
}

#[derive(Clone)]
pub struct LunaMcp {
    core: Arc<AgentCore>,
    tool_router: ToolRouter<Self>,
}

#[tool_router]
impl LunaMcp {
    pub fn new(core: Arc<AgentCore>) -> Self {
        Self {
            core,
            tool_router: Self::tool_router(),
        }
    }

    /// Run read-only self-diagnostics covering profile, storage, logs, plugins, libmpv, and updater.
    #[tool(annotations(read_only_hint = true))]
    async fn doctor(&self) -> Result<CallToolResult, McpError> {
        wrap(self.core.doctor())
    }

    /// Return a read-only redacted runtime, configuration, library, plugin, and relay snapshot.
    #[tool(annotations(read_only_hint = true))]
    async fn status(&self) -> Result<CallToolResult, McpError> {
        wrap(self.core.status())
    }

    /// Return the most recent parsed and redacted JSONL log lines.
    #[tool(annotations(read_only_hint = true))]
    async fn tail_logs(
        &self,
        Parameters(req): Parameters<TailLogsArgs>,
    ) -> Result<CallToolResult, McpError> {
        wrap(self.core.tail_logs(&req))
    }

    /// Create a redacted diagnostic ZIP bundle (logs, settings, doctor, status, version).
    #[tool(annotations(read_only_hint = false, destructive_hint = false, idempotent_hint = true))]
    async fn create_debug_bundle(
        &self,
        Parameters(req): Parameters<DebugBundleArgs>,
    ) -> Result<CallToolResult, McpError> {
        wrap(self.core.debug_bundle(&req, Source::Mcp))
    }

    /// Read the redacted LunaMPV application settings.
    #[tool(annotations(read_only_hint = true))]
    async fn get_settings(&self) -> Result<CallToolResult, McpError> {
        wrap(self.core.get_settings())
    }

    /// Update LunaMPV settings. Pass dry_run=true to preview changes without writing.
    #[tool(annotations(read_only_hint = false, destructive_hint = false, idempotent_hint = true))]
    async fn update_settings(
        &self,
        Parameters(req): Parameters<SettingsUpdateArgs>,
    ) -> Result<CallToolResult, McpError> {
        wrap(self.core.update_settings(&req, Source::Mcp))
    }

    /// List recent watch-later playback history entries (paths redacted).
    #[tool(annotations(read_only_hint = true))]
    async fn list_history(
        &self,
        Parameters(req): Parameters<HistoryListArgs>,
    ) -> Result<CallToolResult, McpError> {
        wrap(self.core.list_history(&req))
    }

    /// Clear all playback history. Destructive: requires confirm=true (or dry_run=true to preview).
    #[tool(annotations(read_only_hint = false, destructive_hint = true, idempotent_hint = true))]
    async fn clear_history(
        &self,
        Parameters(req): Parameters<HistoryClearArgs>,
    ) -> Result<CallToolResult, McpError> {
        wrap(self.core.clear_history(&req, Source::Mcp))
    }

    /// Read the current persisted playlist queue.
    #[tool(annotations(read_only_hint = true))]
    async fn get_playlist(&self) -> Result<CallToolResult, McpError> {
        wrap(self.core.get_playlist())
    }

    /// Append media file paths or URLs to the playlist. Supports dry_run=true.
    #[tool(annotations(
        read_only_hint = false,
        destructive_hint = false,
        idempotent_hint = false
    ))]
    async fn add_playlist_items(
        &self,
        Parameters(req): Parameters<PlaylistAddArgs>,
    ) -> Result<CallToolResult, McpError> {
        wrap(self.core.add_playlist(&req, Source::Mcp))
    }

    /// Clear all playlist items. Destructive: requires confirm=true (or dry_run=true to preview).
    #[tool(annotations(read_only_hint = false, destructive_hint = true, idempotent_hint = true))]
    async fn clear_playlist(
        &self,
        Parameters(req): Parameters<PlaylistClearArgs>,
    ) -> Result<CallToolResult, McpError> {
        wrap(self.core.clear_playlist(&req, Source::Mcp))
    }

    /// List discovered built-in and user-installed plugins with capability states.
    #[tool(annotations(read_only_hint = true))]
    async fn list_plugins(&self) -> Result<CallToolResult, McpError> {
        wrap(self.core.list_plugins())
    }

    /// Enable or disable a plugin by ID. Supports dry_run=true.
    #[tool(annotations(read_only_hint = false, destructive_hint = false, idempotent_hint = true))]
    async fn set_plugin_enabled(
        &self,
        Parameters(req): Parameters<PluginToggleArgs>,
    ) -> Result<CallToolResult, McpError> {
        wrap(self.core.set_plugin_enabled(&req, Source::Mcp))
    }

    /// Uninstall a user-installed plugin. Destructive: requires confirm=true (or dry_run=true).
    #[tool(annotations(
        read_only_hint = false,
        destructive_hint = true,
        idempotent_hint = false
    ))]
    async fn uninstall_plugin(
        &self,
        Parameters(req): Parameters<PluginUninstallArgs>,
    ) -> Result<CallToolResult, McpError> {
        wrap(self.core.uninstall_plugin(&req, Source::Mcp))
    }

    /// List available GLSL shaders and VapourSynth scripts for Quality Lab.
    #[tool(annotations(read_only_hint = true))]
    async fn list_quality_shaders(
        &self,
        Parameters(req): Parameters<QualityShadersArgs>,
    ) -> Result<CallToolResult, McpError> {
        wrap(self.core.list_quality_shaders(&req))
    }

    /// List shareable local application windows and displays for Watch Together live broadcast.
    #[tool(annotations(read_only_hint = true))]
    async fn list_capture_sources(&self) -> Result<CallToolResult, McpError> {
        wrap(self.core.list_capture_sources())
    }
}

#[tool_handler(router = self.tool_router)]
impl ServerHandler for LunaMcp {
    fn get_info(&self) -> ServerConfig {
        ServerConfig::new(ServerCapabilities::builder().enable_tools().build())
            .with_server_info(Implementation::new(
                env!("CARGO_PKG_NAME"),
                env!("CARGO_PKG_VERSION"),
            ))
            .with_instructions(
                "LunaMPV desktop media player MCP server. Call `doctor` first when a check or action fails. \
                 All mutating tools accept `dry_run: true` for safe previews. Destructive tools (`clear_history`, \
                 `clear_playlist`, `uninstall_plugin`) require explicit `confirm: true`. Domain errors return \
                 {ok:false,error:{code,message,hint}}; follow `hint` to recover.",
            )
    }
}

pub async fn serve(core: Arc<AgentCore>) -> anyhow::Result<()> {
    let service = LunaMcp::new(core).serve(stdio()).await?;
    service.waiting().await?;
    Ok(())
}
