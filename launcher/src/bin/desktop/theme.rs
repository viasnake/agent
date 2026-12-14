use eframe::egui::{self, Button, Color32, RichText, Stroke, Ui, vec2};

pub const PRIMARY: Color32 = Color32::from_rgb(14, 111, 99);

pub fn style(ctx: &egui::Context) {
    for theme in [egui::Theme::Dark, egui::Theme::Light] {
        ctx.style_mut_of(theme, |style| {
            let v = &mut style.visuals;
            let color = |light, dark| {
                Color32::from_hex(if theme == egui::Theme::Dark {
                    dark
                } else {
                    light
                })
                .unwrap()
            };
            let fg = color("#1b252d", "#e6edf2");
            let muted = color("#536371", "#a2b2c0");
            let edge = color("#d5dde2", "#303a44");
            let accent = color("#09665c", "#6cdec9");
            let button = color("#f6f8fa", "#202933");
            let hover = color("#e8edf1", "#2a3641");
            let base = color("#ffffff", "#10161e");
            v.panel_fill = base;
            v.window_fill = base;
            v.window_stroke = Stroke::new(1., edge);
            v.faint_bg_color = color("#f4f7f9", "#161e27");
            v.extreme_bg_color = base;
            v.text_edit_bg_color = Some(base);
            v.weak_text_color = Some(muted);
            v.selection.bg_fill = color("#d9f1eb", "#183c3c");
            v.selection.stroke = Stroke::new(1.5, accent);
            v.hyperlink_color = accent;
            v.warn_fg_color = color("#885708", "#f1b865");
            v.error_fg_color = color("#b72a38", "#ff9398");
            let w = &mut v.widgets;
            w.noninteractive.fg_stroke = Stroke::new(1., fg);
            w.noninteractive.bg_stroke = Stroke::new(1., edge);
            w.noninteractive.bg_fill = base;
            for (widget, fill, border) in [
                (&mut w.inactive, button, edge),
                (&mut w.hovered, hover, accent),
                (&mut w.active, hover, accent),
                (&mut w.open, hover, accent),
            ] {
                widget.fg_stroke = Stroke::new(1.4, fg);
                widget.bg_fill = fill;
                widget.weak_bg_fill = fill;
                widget.bg_stroke = Stroke::new(1., border);
                widget.corner_radius = 5.into();
                widget.expansion = 0.;
            }
            style.spacing.item_spacing = vec2(8., 8.);
            style.spacing.button_padding = vec2(10., 6.);
            style.spacing.interact_size.y = 28.;
            style.spacing.window_margin = egui::Margin::same(18);
            style.animation_time = 0.1;
            for (key, size) in [
                (egui::TextStyle::Body, 14.),
                (egui::TextStyle::Button, 14.),
                (egui::TextStyle::Small, 12.),
                (egui::TextStyle::Heading, 20.),
            ] {
                style
                    .text_styles
                    .insert(key, egui::FontId::proportional(size));
            }
        });
    }
}

pub fn modal(ctx: &egui::Context, id: &'static str) -> egui::Modal {
    egui::Modal::new(egui::Id::unique(id)).frame(egui::Frame::window(&ctx.global_style()))
}

pub fn primary(ui: &mut Ui, enabled: bool, label: &str) -> egui::Response {
    let button = Button::new(RichText::new(label).color(Color32::WHITE))
        .fill(PRIMARY)
        .min_size(vec2(66., 30.));
    ui.add_enabled(enabled, button)
}

pub fn danger(ui: &mut Ui, enabled: bool, label: &str) -> egui::Response {
    ui.add_enabled(
        enabled,
        Button::new(RichText::new(label).color(ui.visuals().error_fg_color)),
    )
}

pub fn mark(ui: &mut Ui, size: f32) {
    let (rect, _) = ui.allocate_exact_size(vec2(size, size), egui::Sense::hover());
    let paint = ui.painter();
    paint.rect_filled(rect, 5, PRIMARY);
    for i in [0.36, 0.64] {
        let center = rect.min + vec2(0.5, i) * size;
        paint.rect_filled(
            egui::Rect::from_center_size(center, vec2(0.61, 0.18) * size),
            1,
            Color32::WHITE,
        );
        paint.circle_filled(center + vec2(0.2 * size, 0.), size * 0.045, PRIMARY);
    }
}

pub fn dot(ui: &mut Ui, color: Color32) {
    let (r, _) = ui.allocate_exact_size(vec2(8., 8.), egui::Sense::hover());
    ui.painter().circle_filled(r.center(), 3.5, color);
}
