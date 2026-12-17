use super::Launcher;
use super::{api::Client, theme};
use agent_launcher::Config;
use anyhow::{Result, ensure};
use eframe::egui::{self, Context, Event, Key};
use std::{net::TcpStream, sync::mpsc, time::Duration};
use tungstenite::{
    Message,
    client::{IntoClientRequest, client_with_config},
    protocol::WebSocketConfig,
};

const ROWS: u16 = 24;
const COLS: u16 = 80;
enum Output {
    Ready,
    Data(tungstenite::Bytes),
    End(bool),
}

pub struct Terminal {
    screen: vt100::Parser,
    input: mpsc::SyncSender<Vec<u8>>,
    output: mpsc::Receiver<Output>,
    status: &'static str,
    ready: bool,
    warning: bool,
}

impl Terminal {
    pub fn open(ctx: &Context, config: &Config) -> Self {
        let (input, keys) = mpsc::sync_channel(32);
        let (tx, output) = mpsc::sync_channel(32);
        let config = config.clone();
        let ctx = ctx.clone();
        std::thread::spawn(move || {
            let send = |event| {
                let result = tx.send(event);
                ctx.request_repaint();
                result
            };
            let result = connect(&config, &keys, &send);
            let _ = send(Output::End(result.is_ok()));
        });
        Self {
            screen: vt100::Parser::new(ROWS, COLS, 1000),
            input,
            output,
            status: "接続中…",
            ready: false,
            warning: false,
        }
    }

    pub fn show(&mut self, ctx: &Context) -> bool {
        for event in self.output.try_iter().take(64) {
            match event {
                Output::Ready => {
                    self.status = "接続済み";
                    self.ready = true;
                }
                Output::Data(data) => self.screen.process(&data),
                Output::End(ok) => {
                    self.ready = false;
                    self.status = if ok {
                        "切断しました"
                    } else {
                        "接続が終了しました。VM とターミナルの使用状況を確認してください。"
                    };
                }
            }
        }
        let mut close = false;
        theme::modal(ctx, "terminal").show(ctx, |ui| {
            let bounds = ctx.content_rect().size();
            ui.set_width((bounds.x - 80.).min(820.));
            ui.horizontal(|ui| {
                ui.heading("ターミナル");
                if ui.button("切断して閉じる").clicked() {
                    close = true;
                }
                if ui.button("Ctrl + C").clicked() {
                    self.send(vec![3]);
                }
            });
            ui.weak(format!("作業ユーザーのホーム  ·  {}", self.status));
            egui::Frame::NONE
                .fill(ui.visuals().extreme_bg_color)
                .inner_margin(8)
                .show(ui, |ui| {
                    let line = ((bounds.y - 175.) / f32::from(ROWS)).clamp(10., 20.);
                    let font =
                        egui::FontId::monospace((line * 0.78).min(ui.available_width() / 50.));
                    let (rect, response) = ui.allocate_exact_size(
                        egui::vec2(ui.available_width(), line * f32::from(ROWS)),
                        egui::Sense::click(),
                    );
                    let screen = self.screen.screen_mut();
                    if response.hovered() {
                        let delta = ui.input(|i| i.smooth_scroll_delta.y) / line;
                        if delta != 0. {
                            screen.set_scrollback(
                                (screen.scrollback() as f32 + delta.signum() * delta.abs().ceil())
                                    .max(0.) as usize,
                            );
                        }
                    }
                    let paint = ui.painter_at(rect);
                    for (i, row) in screen.rows(0, COLS).enumerate() {
                        paint.text(
                            rect.min + egui::vec2(0., line * i as f32),
                            egui::Align2::LEFT_TOP,
                            row,
                            font.clone(),
                            ui.visuals().text_color(),
                        );
                    }
                    if self.ready && screen.scrollback() == 0 && !screen.hide_cursor() {
                        let (y, x) = screen.cursor_position();
                        let cell = paint
                            .layout_no_wrap("X".into(), font, ui.visuals().text_color())
                            .size()
                            .x;
                        let start = rect.min + egui::vec2(f32::from(x) * cell, f32::from(y) * line);
                        paint.vline(
                            start.x,
                            start.y..=start.y + line,
                            egui::Stroke::new(1.5, ui.visuals().hyperlink_color),
                        );
                    }
                });
            if self.warning {
                ui.colored_label(
                    ui.visuals().warn_fg_color,
                    "入力が長すぎるか、送信が追いついていません。内容を確認してください。",
                );
            }
            if self.ready && !close && ui.input(|i| i.focused) {
                let keys = ui.input(|i| i.events.iter().filter_map(key_bytes).collect::<Vec<_>>());
                for key in keys {
                    self.send(key);
                }
            }
        });
        close
    }

    fn send(&mut self, bytes: Vec<u8>) {
        if !self.ready || bytes.is_empty() {
            return;
        }
        self.screen.screen_mut().set_scrollback(0);
        self.warning = bytes.len() > 8192 || self.input.try_send(bytes).is_err();
    }
}

fn key_bytes(event: &Event) -> Option<Vec<u8>> {
    let s = match event {
        Event::Text(s) | Event::Paste(s) => s.as_str(),
        Event::Copy if !cfg!(target_os = "macos") => "\x03",
        Event::Key {
            key,
            pressed: true,
            modifiers,
            ..
        } => {
            if modifiers.ctrl
                && key.name().len() == 1
                && key.name().as_bytes()[0].is_ascii_alphabetic()
            {
                return Some(vec![key.name().as_bytes()[0] & 31]);
            }
            match key {
                Key::Enter => "\r",
                Key::Backspace => "\x7f",
                Key::Tab => "\t",
                Key::Escape => "\x1b",
                Key::ArrowUp => "\x1b[A",
                Key::ArrowDown => "\x1b[B",
                Key::ArrowRight => "\x1b[C",
                Key::ArrowLeft => "\x1b[D",
                Key::Home => "\x1b[H",
                Key::End => "\x1b[F",
                Key::Delete => "\x1b[3~",
                _ => return None,
            }
        }
        _ => return None,
    };
    Some(s.as_bytes().to_vec())
}

fn connect(
    config: &Config,
    keys: &mpsc::Receiver<Vec<u8>>,
    send: &impl Fn(Output) -> Result<(), mpsc::SendError<Output>>,
) -> Result<()> {
    let mut socket = {
        let _guard = super::VM_ACCESS.lock().unwrap_or_else(|e| e.into_inner());
        let launcher = Launcher::open()?;
        launcher.check_guest(config, true)?;
        let (cookie, csrf) = Client::new(config).terminal_session()?;
        let stream = TcpStream::connect_timeout(
            &([127, 0, 0, 1], config.resources.port).into(),
            Duration::from_secs(4),
        )?;
        stream.set_read_timeout(Some(Duration::from_secs(8)))?;
        stream.set_write_timeout(Some(Duration::from_secs(4)))?;
        let mut request = format!("ws://127.0.0.1:{}/api/terminal", config.resources.port)
            .into_client_request()?;
        let headers = request.headers_mut();
        headers.insert("Origin", config.url().parse()?);
        headers.insert("Sec-Fetch-Site", "same-origin".parse()?);
        headers.insert("Cookie", format!("agent_session={cookie}").parse()?);
        headers.insert(
            "Sec-WebSocket-Protocol",
            format!("agent-terminal, csrf.{csrf}").parse()?,
        );
        let limits = WebSocketConfig::default()
            .max_message_size(Some(65536))
            .max_frame_size(Some(65536));
        let (socket, res) = client_with_config(request, stream, Some(limits))
            .map_err(|_| anyhow::anyhow!("terminal connection failed"))?;
        ensure!(
            res.headers()
                .get("Sec-WebSocket-Protocol")
                .is_some_and(|h| h == "agent-terminal"),
            "terminal protocol"
        );
        socket
    };
    socket
        .get_mut()
        .set_read_timeout(Some(Duration::from_millis(30)))?;
    let mut ready = false;
    loop {
        loop {
            match keys.try_recv() {
                Ok(bytes) if ready => socket.send(Message::binary(bytes))?,
                Ok(_) | Err(mpsc::TryRecvError::Empty) => break,
                Err(mpsc::TryRecvError::Disconnected) => {
                    let _ = socket.close(None);
                    return Ok(());
                }
            }
        }
        match socket.read() {
            Ok(Message::Text(s)) if s == "ready" && !ready => {
                socket.send(Message::text(
                    serde_json::json!({"cols":COLS,"rows":ROWS}).to_string(),
                ))?;
                ready = true;
                send(Output::Ready)?;
            }
            Ok(Message::Binary(data)) if ready => send(Output::Data(data))?,
            Ok(Message::Close(frame)) => {
                return if frame.is_some_and(|f| u16::from(f.code) == 1000) {
                    Ok(())
                } else {
                    anyhow::bail!("terminal closed")
                };
            }
            Ok(Message::Ping(_) | Message::Pong(_)) => {}
            Err(tungstenite::Error::Io(e))
                if matches!(
                    e.kind(),
                    std::io::ErrorKind::WouldBlock | std::io::ErrorKind::TimedOut
                ) => {}
            _ => anyhow::bail!("terminal disconnected"),
        }
    }
}
