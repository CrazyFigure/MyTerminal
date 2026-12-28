pub mod agent_attachments;
pub mod agent_bridge;
pub mod agent_chat;
pub mod agent_tools;
pub mod commands;
pub mod crypto;
pub mod error;
pub mod models;
pub mod state;
pub mod storage;
pub mod webdav;

// 库单测不属于 Cargo 的集成测试目标，单独链接与桌面相同的 Windows 资源。
#[cfg(all(test, windows, target_env = "msvc"))]
#[link(name = "resource", kind = "static", modifiers = "-bundle")]
extern "C" {}
