import { Copy, ShieldCheck } from "lucide-react";

import type { TranslationKey } from "../../i18n";
import type { AgentBridgeStatus } from "../../types";
import { buildAgentMcpConfig } from "./model";

type Props = {
  children: React.ReactNode;
  cliPage: boolean;
  enabled: boolean;
  onCopyConfig: () => void | Promise<unknown>;
  onEnabledChange: (enabled: boolean) => void | Promise<unknown>;
  onOpenExecutionSettings: () => void;
  status: AgentBridgeStatus | null;
  switchBusy: boolean;
  switchLabel: string;
  t: (
    key: TranslationKey,
    replacements?: Record<string, string | number>,
  ) => string;
};

// Agent Bridge 分区聚合运行状态、启停意图与接入配置，状态切换事务仍由弹窗编排层负责。
export function AgentBridgeSettingsSection({
  children,
  cliPage,
  enabled,
  onCopyConfig,
  onEnabledChange,
  onOpenExecutionSettings,
  status,
  switchBusy,
  switchLabel,
  t,
}: Props) {
  const switchTitle = cliPage ? t("fieldCliEnabled") : t("fieldAgentBridgeEnabled");
  return (
    <div className="stack gap-16 settings-mcp-pane">
      <section
        className={`settings-section-block agent-bridge-control ${switchBusy ? "is-pending" : ""}`}
      >
        <div className="section-row">
          <div>
            <h3>{cliPage ? "CLI" : t("agentBridgeTitle")}</h3>
          </div>
          {/* CLI、MCP 与 AI 助手共用同一份执行规则，这里只做跳转入口，避免出现第二份可编辑表单。 */}
          <div className="section-row compact">
            <button
              className="secondary-button slim agent-provider-header-action"
              onClick={onOpenExecutionSettings}
              type="button"
            >
              <ShieldCheck size={14} /> {t("openExecutionSettings")}
            </button>
          </div>
        </div>
        <div
          className={`agent-toggle-field agent-bridge-power ${switchBusy ? "is-pending" : ""}`}
        >
          <span>{switchTitle}</span>
          <input
            aria-label={switchTitle}
            checked={enabled}
            disabled={switchBusy}
            type="checkbox"
            onChange={(event) => void onEnabledChange(event.target.checked)}
          />
          <strong>{switchLabel}</strong>
        </div>

        {cliPage ? <p className="settings-helper-text">{t("cliIntro")}</p> : (
          <div className="settings-about-grid agent-bridge-status-grid">
            <span>{t("agentBridgeRunState")}</span>
            <strong>
              {enabled && status?.running
                ? t("statusRunningLabel")
                : t("statusStoppedLabel")}
            </strong>
            <span>{t("agentBridgePort")}</span>
            <strong>{enabled && status?.port ? status.port : t("metricUnavailable")}</strong>
            <span>{t("agentBridgeDiscoveryPath")}</span>
            <strong>{status?.discoveryPath ?? t("metricUnavailable")}</strong>
          </div>
        )}
      </section>

      {/* 复用开关布局，接入说明和配置仅显示当前入口的内容。 */}
      {children}
      {!cliPage && (
        <details className="settings-section-block">
          <summary>{t("mcpManual")}</summary>
          <div className="section-row">
            <div>
              <h3>{t("agentBridgeUsageTitle")}</h3>
              <p>{t("agentBridgeUsageDesc")}</p>
            </div>
            <button
              className="secondary-button"
              onClick={() => void onCopyConfig()}
              type="button"
            >
              <Copy size={16} /> {t("copyAgentBridgeConfig")}
            </button>
          </div>
          <div className="agent-bridge-code-grid">
            <label className="span-2">
              <span>{t("agentBridgeMcpConfig")}</span>
              {/* MCP 配置通常包含多行环境变量与启动参数，增加默认高度以减少查看时滚动。 */}
              <textarea
                readOnly
                rows={15}
                spellCheck={false}
                value={buildAgentMcpConfig(status)}
              />
            </label>
          </div>
        </details>
      )}
    </div>
  );
}
