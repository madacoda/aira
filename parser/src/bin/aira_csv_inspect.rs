//! Standalone zero-Python-DLL CLI binary streaming NDJSON CSV/GZIP/ZIP inspection events.

use std::io::{self, Write};
use std::process::ExitCode;

use _aira_core::generic_parser::{
    format_error_event, inspect_path_ndjson, DelimiterOption, HeaderOption, InspectOptions,
    DEFAULT_MAX_DECOMPRESSED_BYTES,
};

fn parse_args() -> Result<InspectOptions, String> {
    let mut file_path: Option<String> = None;
    let mut display_name: Option<String> = None;
    let mut display_size: Option<u64> = None;
    let mut delimiter = DelimiterOption::Auto;
    let mut header = HeaderOption::Auto;
    let mut max_decompressed_bytes = DEFAULT_MAX_DECOMPRESSED_BYTES;
    let mut progress_interval_ms = 90_u64;

    let mut args = std::env::args().skip(1);
    while let Some(flag) = args.next() {
        let val = args
            .next()
            .ok_or_else(|| format!("Missing value for flag '{flag}'"))?;
        match flag.as_str() {
            "--file" => file_path = Some(val),
            "--name" => display_name = Some(val),
            "--size" => {
                display_size = Some(
                    val.parse::<u64>()
                        .map_err(|_| format!("Invalid --size value: '{val}'"))?,
                );
            }
            "--delimiter" => {
                delimiter = match val.as_str() {
                    "auto" => DelimiterOption::Auto,
                    "," => DelimiterOption::Fixed(b','),
                    ";" => DelimiterOption::Fixed(b';'),
                    "|" => DelimiterOption::Fixed(b'|'),
                    "\t" | "\\t" | "tab" => DelimiterOption::Fixed(b'\t'),
                    other => return Err(format!("Unsupported --delimiter value: '{other}'")),
                };
            }
            "--header" => {
                header = match val.as_str() {
                    "auto" => HeaderOption::Auto,
                    "true" | "1" => HeaderOption::True,
                    "false" | "0" => HeaderOption::False,
                    other => return Err(format!("Unsupported --header value: '{other}'")),
                };
            }
            "--max-decompressed-bytes" => {
                max_decompressed_bytes = val
                    .parse::<u64>()
                    .map_err(|_| format!("Invalid --max-decompressed-bytes value: '{val}'"))?;
            }
            "--progress-ms" => {
                progress_interval_ms = val
                    .parse::<u64>()
                    .map_err(|_| format!("Invalid --progress-ms value: '{val}'"))?;
            }
            other => return Err(format!("Unknown flag '{other}'")),
        }
    }

    let fp = file_path.ok_or_else(|| "Missing required --file <path> argument".to_string())?;
    let name = display_name.unwrap_or_else(|| {
        std::path::Path::new(&fp)
            .file_name()
            .and_then(|s| s.to_str())
            .unwrap_or("upload.csv")
            .to_string()
    });

    Ok(InspectOptions {
        file_path: fp,
        display_name: name,
        display_size,
        delimiter,
        header,
        max_decompressed_bytes,
        progress_interval_ms,
    })
}

fn main() -> ExitCode {
    let stdout = io::stdout();
    let mut out = stdout.lock();

    let opts = match parse_args() {
        Ok(o) => o,
        Err(err) => {
            let _ = out.write_all(format_error_event(&err).as_bytes());
            let _ = out.flush();
            return ExitCode::FAILURE;
        }
    };

    let res = inspect_path_ndjson(&opts, &mut |line| {
        out.write_all(line.as_bytes())?;
        out.flush()
    });

    if let Err(err) = res {
        let _ = out.write_all(format_error_event(&err).as_bytes());
        let _ = out.flush();
        return ExitCode::FAILURE;
    }

    ExitCode::SUCCESS
}
