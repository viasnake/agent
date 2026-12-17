use super::{Section, Setup, fields, text};
use eframe::egui::{self, RichText, Ui};
use serde_json::{Value, json};

impl Section {
    pub fn target(proposal: &Value) -> Self {
        match text(proposal, "target") {
            "auto" => Self::Auto,
            "mcp" => Self::Mcp,
            "credentials" => Self::Credentials,
            "git" => Self::Git,
            "network" => Self::Network,
            "skills" => Self::Skills,
            "instructions" => Self::Instructions,
            "agent" => Self::Agent,
            "memory" => Self::Memory,
            _ => Self::Models,
        }
    }
}

fn is_change(p: &Value) -> bool {
    p["enabled"].is_boolean()
        || p["instruction"].is_string()
        || fields::LIMITS.iter().any(|(key, _, _)| p[*key].is_u64())
}

impl Setup {
    pub(super) fn apply_proposal(&mut self, proposal: Value) {
        if self.section.path() == "settings"
            && (!proposal["revision"].is_u64()
                || self.editor.draft["revision"] != proposal["revision"]
                || proposal
                    .get("baseRevision")
                    .is_some_and(|base| base != &proposal["revision"]))
        {
            self.editor.error =
                Some("設定が更新されたため、提案を反映せずに現在の設定を表示しています。".into());
            return;
        }
        if self.section == Section::Models {
            let target = text(&proposal, "target");
            if let Some(&(_, provider, auth)) =
                fields::PROVIDERS.iter().find(|(_, provider, auth)| {
                    if target == "chatgpt" {
                        *provider == "openai" && *auth == "oauth"
                    } else if target == "amazon-bedrock-api-key" {
                        *provider == "amazon-bedrock" && *auth == "api_key"
                    } else {
                        *provider == target
                    }
                })
            {
                fields::add_model(&mut self.editor, provider, auth);
            }
        } else if self.section == Section::Instructions {
            let addition = text(&proposal, "instruction").trim();
            let previous = text(&self.editor.saved, "instructions");
            let separator = if previous.is_empty() { "" } else { "\n" };
            if !addition.is_empty() && addition.encode_utf16().count() <= 300 {
                let updated = format!("{previous}{separator}{addition}");
                if updated.encode_utf16().count() <= 16000 {
                    self.editor.draft["instructions"] = json!(updated);
                }
            }
        } else if self.section == Section::Mcp {
            if let (Some(index), Some(enabled)) = (
                proposal["server"].as_u64().filter(|i| (1..=10).contains(i)),
                proposal["enabled"].as_bool(),
            ) && let Some(server) = self.editor.draft["mcp"].get_mut(index as usize - 1)
                && server["enabled"].is_boolean()
            {
                server["enabled"] = json!(enabled);
                self.editor.selected = server["id"].as_str().map(str::to_owned);
            }
        } else if self.section == Section::Agent {
            for (key, limit) in fields::LIMITS.map(|(k, _, limit)| (k, limit)) {
                if let Some(n) = proposal[key].as_u64().filter(|n| (1..=limit).contains(n)) {
                    self.editor.draft["limits"][key] = json!(n);
                }
            }
        }
        if self.editor.dirty() {
            self.editor.proposed = Some(self.section);
        } else if is_change(&proposal) {
            self.editor.notice = "変更はありません".into();
        }
    }

    pub(super) fn reviewing(&self) -> bool {
        self.editor.proposed.is_some_and(|s| s != Section::Models)
            || self.proposal.as_ref().is_some_and(is_change)
    }

    pub(super) fn review(&self, ui: &mut Ui) {
        let saved = &self.editor.saved;
        let draft = &self.editor.draft;
        match self.section {
            Section::Instructions => {
                ui.weak("すべてのセッションの指示に次の内容を追記します。");
                let old = text(saved, "instructions");
                let new = text(draft, "instructions");
                ui.add(egui::Label::new(new.strip_prefix(old).unwrap_or(new).trim()).wrap());
            }
            Section::Mcp => {
                for (before, after) in saved["mcp"]
                    .as_array()
                    .into_iter()
                    .flatten()
                    .zip(draft["mcp"].as_array().into_iter().flatten())
                {
                    if before["enabled"] == after["enabled"] {
                        continue;
                    }
                    let enable = after["enabled"] == true;
                    ui.weak(if enable {
                        "全セッションでこのサーバーのツールが利用可能になります。"
                    } else {
                        "全セッションでこのサーバーのツールを無効にします。"
                    });
                    ui.strong(text(after, "name"));
                    let local = after["transport"] == "stdio";
                    ui.add(
                        egui::Label::new(text(after, if local { "command" } else { "url" })).wrap(),
                    );
                    if local && enable {
                        ui.weak("登録済みの引数と環境変数でコマンドを起動します。");
                    }
                    ui.strong(if enable {
                        "無効  →  有効"
                    } else {
                        "有効  →  無効"
                    });
                }
            }
            Section::Agent => {
                ui.weak("すべてのセッションで、次の応答から適用されます。");
                for (key, label, _) in fields::LIMITS {
                    let old = &saved["limits"][key];
                    let new = &draft["limits"][key];
                    if old != new {
                        ui.horizontal(|ui| {
                            ui.label(label);
                            ui.with_layout(
                                egui::Layout::right_to_left(egui::Align::Center),
                                |ui| {
                                    ui.strong(RichText::new(new.to_string()).size(18.));
                                    ui.weak(format!("{old}  →"));
                                },
                            );
                        });
                    }
                }
            }
            _ => unreachable!("only concrete changes have a review"),
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn stage(proposal: Value) -> Setup {
        let mut s = Setup::new(true, Section::target(&proposal), None);
        s.editor.replace(json!({
            "revision":4, "instructions":"Existing", "models":[], "workCredentials":[],
            "mcp":[{"id":"one","enabled":false},{"id":"two","enabled":false}], "limits":{"runSeconds":120}
        }));
        s.apply_proposal(proposal);
        s
    }

    #[test]
    fn instructions_append_and_servers_change_only_at_the_inspected_revision() {
        let a = stage(
            json!({"target":"instructions","revision":4,"baseRevision":4,"instruction":"日本語で回答する"}),
        );
        assert!(a.reviewing());
        assert_eq!(a.editor.saved["instructions"], "Existing");
        assert_eq!(a.editor.draft["instructions"], "Existing\n日本語で回答する");
        let toggle = |rev, id| {
            stage(
                json!({"target":"mcp","revision":4,"baseRevision":rev,"server":id,"enabled":true}),
            )
        };
        let server = toggle(4, 2);
        assert!(server.reviewing());
        assert_eq!(server.editor.selected.as_deref(), Some("two"));
        let mut expected = server.editor.saved.clone();
        expected["mcp"][1]["enabled"] = json!(true);
        assert_eq!(server.editor.draft, expected);
        assert!(!toggle(3, 2).dirty());
        assert!(!toggle(4, 0).dirty());
        assert!(!toggle(4, 3).dirty());
    }

    #[test]
    fn adding_and_cancelling_a_connection_preserves_the_saved_editor() {
        let mut s = stage(json!({"target":"amazon-bedrock-api-key","revision":4}));
        assert_eq!(s.editor.draft["models"][0]["auth"], "api_key");
        s.switch(Section::Models);
        assert!(!s.dirty());
    }
}
