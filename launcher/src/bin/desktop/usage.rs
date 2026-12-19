use super::api::{Usage, UsageRow, UsageTotals};
use super::theme;
use eframe::egui::{self, Align, Layout, RichText, Ui, vec2};

fn count(tokens: u64) -> String {
    let mut text = tokens.to_string();
    let digits = text.len();
    for offset in (3..digits).step_by(3) {
        text.insert(digits - offset, ',');
    }
    text
}

// Pi prices each call at the time of use. A missing price is not a free call.
fn dollars(cost: Option<f64>, precision: usize) -> String {
    let Some(cost) = cost else {
        return "不明".into();
    };
    let least = 10_f64.powi(-(precision as i32));
    if cost > 0. && cost < least {
        return format!("${least:.precision$} 未満");
    }
    let mut value = format!("${cost:.precision$}");
    let min_len = value.len() - precision + 2;
    while value.len() > min_len && value.ends_with('0') {
        value.pop();
    }
    value
}

fn summary(total: &UsageTotals) -> String {
    let fee = match total.cost {
        Some(_) => format!("推定 {}", dollars(total.cost, 4)),
        None => "料金不明".into(),
    };
    format!("{} トークン  ·  {fee}", count(total.total_tokens))
}

fn line(ui: &mut Ui, label: &str, value: String) {
    ui.horizontal(|ui| {
        ui.with_layout(Layout::right_to_left(Align::Center), |ui| {
            ui.label(RichText::new(value).size(14.));
            ui.with_layout(Layout::left_to_right(Align::Center), |ui| {
                ui.add(egui::Label::new(RichText::new(label).weak().size(14.)).truncate())
                    .on_hover_text(label);
            });
        });
    });
}

fn breakdown(ui: &mut Ui, heading: &str, rows: &[UsageRow]) {
    if rows.is_empty() {
        return;
    }
    ui.separator();
    ui.strong(heading);
    for row in rows {
        line(
            ui,
            &row.name,
            format!(
                "{} トークン  ·  {}",
                count(row.total_tokens),
                dollars(row.cost, 6)
            ),
        );
    }
}

fn details(ui: &mut Ui, usage: &Usage, active: bool) {
    let total = &usage.total;
    ui.spacing_mut().item_spacing.y = 4.;
    ui.spacing_mut().interact_size.y = 20.;
    ui.horizontal(|ui| {
        ui.label(theme::heading(ui, "このセッションの累計", 16.));
        if active {
            ui.label(
                RichText::new("生成中の未確定分は含みません。")
                    .weak()
                    .size(13.),
            );
        }
    });
    ui.add_space(4.);
    line(ui, "合計トークン", count(total.total_tokens));
    line(ui, "推定料金（USD）", dollars(total.cost, 6));
    ui.separator();
    line(ui, "入力", count(total.input));
    line(ui, "出力", count(total.output));
    line(ui, "キャッシュ読み込み", count(total.cache_read));
    line(ui, "キャッシュ書き込み", count(total.cache_write));
    breakdown(ui, "モデル別", &usage.models);
    breakdown(ui, "ツール別", &usage.tools);
    ui.separator();
    ui.weak(if total.cost.is_none() {
        "料金情報がない項目があるため、合計料金は不明です。"
    } else {
        "料金は目安です。実際の請求額とは異なる場合があります。"
    });
}

pub(super) fn show(ui: &mut Ui, usage: &Usage, active: bool) {
    let text = RichText::new(summary(&usage.total))
        .size(13.)
        .color(theme::MUTED);
    let chart = egui::Atom::paint(vec2(14., 14.), |ui, args| {
        let origin = args.rect.left_bottom();
        for (x, height) in [(2., 5.), (7., 12.), (12., 8.)] {
            ui.painter().line_segment(
                [origin + vec2(x, -1.), origin + vec2(x, -height)],
                egui::Stroke::new(2.5, theme::MUTED),
            );
        }
    });
    let button = egui::Button::new((chart, text))
        .frame_when_inactive(false)
        .min_size(vec2(0., theme::CONTROL))
        .truncate();
    let width = (ui.available_width() - 112.).clamp(theme::CONTROL, 300.);
    let response = ui
        .allocate_ui(vec2(width, theme::CONTROL), |ui| ui.add(button))
        .inner;
    let popup = egui::Popup::from_toggle_button_response(&response)
        .id(ui.make_persistent_id("session-usage"))
        .align(egui::RectAlign::BOTTOM_END)
        .gap(5.)
        .frame(
            egui::Frame::popup(ui.style())
                .inner_margin(16)
                .corner_radius(12),
        )
        .accessible_name("セッションの使用量と推定料金")
        .close_behavior(egui::PopupCloseBehavior::CloseOnClickOutside);
    if !popup.is_open() {
        response.on_hover_text("トークン数と推定料金の内訳を表示");
    }
    popup.show(|ui| {
        ui.set_width(376.);
        ui.set_max_height((ui.ctx().content_rect().height() - 104.).clamp(140., 480.));
        egui::ScrollArea::vertical()
            .auto_shrink([false, true])
            .show(ui, |ui| details(ui, usage, active));
    });
}

#[test]
fn session_totals_distinguish_unpriced_zero_and_small_costs() {
    let mut usage: Usage = serde_json::from_value(super::api::test_usage(0)).unwrap();
    assert_eq!(summary(&usage.total), "0 トークン  ·  推定 $0.00");
    usage.total.total_tokens = 1_234_567;
    usage.total.cost = None;
    assert_eq!(summary(&usage.total), "1,234,567 トークン  ·  料金不明");
    assert_eq!(dollars(None, 6), "不明");
    assert_eq!(dollars(Some(0.000001), 4), "$0.0001 未満");
    assert_eq!(dollars(Some(0.000001), 6), "$0.000001");
    assert_eq!(dollars(Some(0.0000001), 6), "$0.000001 未満");
    assert_eq!(dollars(Some(0.1), 4), "$0.10");
    assert_eq!(dollars(Some(1.234567), 4), "$1.2346");
}
