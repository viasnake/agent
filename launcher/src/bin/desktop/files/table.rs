use crate::theme;
use csv::{ReaderBuilder, StringRecord};
use eframe::egui::{Align, Label, Layout, Rect, RichText, ScrollArea, Ui, UiBuilder, pos2, vec2};

const HEIGHT: f32 = 30.;

#[derive(Default)]
struct Column {
    width: f32,
    numeric: Option<bool>,
}

pub(crate) struct Table {
    rows: Vec<StringRecord>,
    columns: Vec<Column>,
}

impl Table {
    pub(super) fn parse(text: &str, delimiter: u8) -> Option<Self> {
        if text.len() > 256 * 1024 || text.contains('\0') || !matches!(delimiter, b',' | b'\t') {
            return None;
        }
        let text = text.strip_prefix('\u{feff}').unwrap_or(text);
        // csv accepts unfinished quotes. Require field boundaries or doubled quotes.
        let bytes = text.as_bytes();
        let boundary = |&b: &u8| b == delimiter || matches!(b, b'"' | b'\r' | b'\n');
        let mut quotes = text.match_indices('"');
        while let Some((start, _)) = quotes.next() {
            let (end, _) = quotes.next()?;
            if !bytes[..start].last().is_none_or(boundary)
                || !bytes.get(end + 1).is_none_or(boundary)
            {
                return None;
            }
        }

        let reader = ReaderBuilder::new()
            .delimiter(delimiter)
            .has_headers(false)
            .from_reader(bytes);
        let mut rows = Vec::new();
        let mut columns = Vec::new();
        for record in reader.into_records() {
            let row = record.ok()?;
            if row.len() > 128 || rows.len() >= 10_000 || (rows.len() + 1) * row.len() > 100_000 {
                return None;
            }
            columns.resize_with(row.len(), Column::default);
            for (col, field) in columns.iter_mut().zip(&row) {
                if field.len() > 4096 {
                    return None;
                }
                let width: f32 = field
                    .chars()
                    .map(|c| if c.is_ascii() { 8.5 } else { 15. })
                    .sum();
                col.width = col.width.max((width + 16.).clamp(54., 300.));
                let value = field.trim();
                if !rows.is_empty() && !value.is_empty() {
                    *col.numeric.get_or_insert(true) &= value
                        .trim_end_matches('%')
                        .replace(',', "")
                        .parse::<f64>()
                        .is_ok_and(f64::is_finite);
                }
            }
            rows.push(row);
        }
        (!columns.is_empty()).then_some(Self { rows, columns })
    }

    pub(super) fn show(&self, ui: &mut Ui) {
        let view = ui.available_rect_before_wrap();
        let width = self.columns.iter().map(|c| c.width).sum::<f32>();
        let extra = (view.width() - width).max(0.) / self.columns.len() as f32;
        ScrollArea::horizontal()
            .auto_shrink([false, false])
            .show(ui, |ui| {
                ui.set_width(width.max(view.width()));
                ui.spacing_mut().item_spacing.y = 0.;
                self.row(ui, 0, extra);
                ScrollArea::vertical()
                    .id_salt("rows")
                    .auto_shrink([false, false])
                    .scroll_bar_rect(view.intersect(ui.available_rect_before_wrap()))
                    .show_rows(ui, HEIGHT, self.rows.len() - 1, |ui, visible| {
                        for i in visible {
                            self.row(ui, i + 1, extra);
                        }
                    });
            });
    }

    fn row(&self, ui: &mut Ui, index: usize, extra: f32) {
        let (_, rect) = ui.allocate_space(vec2(ui.available_width(), HEIGHT));
        let mut rule = ui.visuals().window_stroke;
        if index != 0 {
            rule.color = rule.color.gamma_multiply(0.5);
        }
        ui.painter().hline(rect.x_range(), rect.bottom(), rule);
        let mut x = rect.left();
        for (col, field) in self.columns.iter().zip(&self.rows[index]) {
            let size = vec2(col.width + extra - 16., HEIGHT);
            let cell = Rect::from_min_size(pos2(x + 8., rect.top()), size);
            x += col.width + extra;
            if !ui.is_rect_visible(cell) {
                continue;
            }
            let layout = if col.numeric == Some(true) {
                Layout::right_to_left(Align::Center)
            } else {
                Layout::left_to_right(Align::Center)
            };
            let text = if index == 0 {
                theme::heading(ui, field, 14.)
            } else {
                RichText::new(field).size(14.)
            };
            ui.new_child(UiBuilder::new().max_rect(cell).layout(layout))
                .add(Label::new(text).truncate().selectable(true));
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn quoted_fields_and_formulas_remain_literal() {
        let text = "\u{feff}名前,値,式\r\n\"東京,\"\"駅\"\"\n南\",001.20,=A2\r\n大阪,-2,";
        let table = Table::parse(text, b',').unwrap();
        assert_eq!(&table.rows[0][0], "名前");
        assert_eq!(table.rows[1], vec!["東京,\"駅\"\n南", "001.20", "=A2"]);
        assert_eq!(table.columns[1].numeric, Some(true));
        assert_eq!(table.columns[2].numeric, Some(false));
        let tsv = Table::parse("a\tb\n1\t\"x\ty\"", b'\t').unwrap();
        assert_eq!(&tsv.rows[1][1], "x\ty");
    }

    #[test]
    fn a_large_table_only_lays_out_visible_rows() {
        let data = format!("item,amount\n{}", "coffee,\"24,000\"\n".repeat(2000));
        let table = Table::parse(&data, b',').unwrap();
        assert_eq!(table.columns[1].numeric, Some(true));
        let ctx = eframe::egui::Context::default();
        let mut output = ctx.run_ui(Default::default(), |ui| {
            ui.set_max_size(vec2(300., 210.));
            table.show(ui);
        });
        output.textures_delta.clear();
        let labels: Vec<_> = output
            .shapes
            .iter()
            .filter_map(|s| match &s.shape {
                eframe::egui::Shape::Text(t) => Some(t.galley.text()),
                _ => None,
            })
            .collect();
        assert!(labels.contains(&"amount") && labels.contains(&"24,000"));
        assert!(labels.len() < 30);
    }

    #[test]
    fn invalid_or_oversized_tables_fall_back_to_source() {
        for text in [
            "",
            "a,b\nc",
            "a,b\nc,\"d",
            "a,b\nc,\"d\"e",
            &",".repeat(128),
            &"x".repeat(4097),
            &"a,b\n".repeat(10_001),
        ] {
            assert!(Table::parse(text, b',').is_none());
        }
    }
}
