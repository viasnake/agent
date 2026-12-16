use eframe::egui::{self, Button, Color32, RichText, Stroke, Ui, vec2};

const fn rgb(value: u32) -> Color32 {
    let [_, r, g, b] = value.to_be_bytes();
    Color32::from_rgb(r, g, b)
}

pub const BLUE: Color32 = rgb(0x61afef);
pub const SIDEBAR: Color32 = rgb(0x21252b);

pub fn running(ui: &Ui) -> Color32 {
    if ui.visuals().dark_mode {
        rgb(0x98c379)
    } else {
        rgb(0x3b6925)
    }
}

pub fn project(ui: &Ui) -> Color32 {
    if ui.visuals().dark_mode {
        rgb(0xd19ae8)
    } else {
        rgb(0x804498)
    }
}

pub fn style(ctx: &egui::Context) {
    for theme in [egui::Theme::Dark, egui::Theme::Light] {
        ctx.style_mut_of(theme, |style| {
            let v = &mut style.visuals;
            let color = |light, dark| {
                if theme == egui::Theme::Dark {
                    dark
                } else {
                    light
                }
            };
            let fg = color(rgb(0x383a42), rgb(0xabb2bf));
            let strong = color(rgb(0x21252b), rgb(0xd7dae0));
            let muted = color(rgb(0x565e6d), rgb(0x9da6b5));
            let edge = color(rgb(0xccd2dc), rgb(0x454c59));
            let accent = color(rgb(0x145fa7), BLUE);
            let button = color(rgb(0xf1f3f7), rgb(0x323842));
            let hover = color(rgb(0xe1e8f3), rgb(0x343a45));
            let base = color(rgb(0xfafafa), rgb(0x282c34));
            v.panel_fill = base;
            v.window_fill = base;
            v.window_stroke = Stroke::new(1., edge);
            v.faint_bg_color = color(rgb(0xeff1f5), SIDEBAR);
            v.extreme_bg_color = color(Color32::WHITE, rgb(0x1d1f23));
            v.text_edit_bg_color = Some(v.extreme_bg_color);
            v.text_cursor.stroke.color = accent;
            v.weak_text_color = Some(muted);
            v.selection.bg_fill = color(rgb(0xdbe8fa), rgb(0x313a4b));
            v.selection.stroke = Stroke::new(1.5, accent);
            v.hyperlink_color = accent;
            v.warn_fg_color = color(rgb(0x855a12), rgb(0xe5c07b));
            v.error_fg_color = color(rgb(0xb32e3a), rgb(0xf0848d));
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
                widget.fg_stroke = Stroke::new(1.4, strong);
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
    let button = if enabled {
        Button::new(RichText::new(label).color(ui.visuals().extreme_bg_color))
            .fill(ui.visuals().hyperlink_color)
    } else {
        Button::new(label)
    };
    ui.add_enabled(enabled, button.min_size(vec2(66., 30.)))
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
    let accent = ui.visuals().hyperlink_color;
    paint.rect_filled(rect, 5, accent);
    for i in [0.36, 0.64] {
        let center = rect.min + vec2(0.5, i) * size;
        paint.rect_filled(
            egui::Rect::from_center_size(center, vec2(0.61, 0.18) * size),
            1,
            ui.visuals().extreme_bg_color,
        );
        paint.circle_filled(center + vec2(0.2 * size, 0.), size * 0.045, accent);
    }
}

pub fn dot(ui: &mut Ui, color: Color32) {
    let (r, _) = ui.allocate_exact_size(vec2(8., 8.), egui::Sense::hover());
    ui.painter().circle_filled(r.center(), 3.5, color);
}
