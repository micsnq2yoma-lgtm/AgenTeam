use tauri::{
    http::{header, Method, Request, Response, StatusCode},
    webview::NewWindowResponse,
    AppHandle, Builder, Url, WebviewUrl, WebviewWindowBuilder, Wry,
};

pub(crate) const LABEL: &str = "mail-m0-qa";
const SCHEME: &str = "agenteam-mail-qa";
const PAGE: &str = "agenteam-mail-qa://localhost/index.html";
const WINDOWS_PAGE: &str = "https://agenteam-mail-qa.localhost/index.html";

pub(crate) fn is_page(url: &Url) -> bool {
    matches!(url.as_str(), PAGE | WINDOWS_PAGE)
}

fn serve(label: &str, request: Request<Vec<u8>>) -> Response<&'static [u8]> {
    let uri = request.uri();
    let allowed = label == LABEL
        && request.method() == Method::GET
        && uri.scheme_str() == Some(SCHEME)
        && uri.authority().is_some_and(|a| a.as_str() == "localhost")
        && uri.query().is_none();
    let asset: Option<(&str, &'static [u8])> = match (allowed, uri.path()) {
        (true, "/index.html") => Some((
            "text/html; charset=utf-8",
            include_bytes!("../../qa/mail-m0/window/index.html"),
        )),
        (true, "/owner.js") => Some((
            "text/javascript; charset=utf-8",
            include_bytes!("../../qa/mail-m0/window/owner.js"),
        )),
        _ => None,
    };
    let (status, (mime, body)) = match asset {
        Some(asset) => (StatusCode::OK, asset),
        None => (StatusCode::NOT_FOUND, ("text/plain", &[][..])),
    };
    Response::builder()
        .status(status)
        .header(header::CONTENT_TYPE, mime)
        .header(header::CACHE_CONTROL, "no-store")
        .header("Referrer-Policy", "no-referrer")
        .header("X-Content-Type-Options", "nosniff")
        .header("Content-Security-Policy", "default-src 'none'; script-src 'self'; style-src 'unsafe-inline'; connect-src ipc: https://ipc.localhost; frame-ancestors 'none'; base-uri 'none'; form-action 'none'")
        .body(body)
        .expect("static QA response headers")
}

pub(crate) fn register(builder: Builder<Wry>) -> Builder<Wry> {
    builder.register_uri_scheme_protocol(SCHEME, |ctx, request| serve(ctx.webview_label(), request))
}

pub(crate) fn open(app: &AppHandle) -> Result<(), String> {
    let page = WebviewUrl::CustomProtocol(Url::parse(PAGE).expect("fixed QA page"));
    WebviewWindowBuilder::new(app, LABEL, page)
        .scroll_bar_style(crate::webview_policy::scroll_bar_style())
        .title("AgenTeam · 邮箱真机验收")
        .inner_size(660.0, 760.0)
        .min_inner_size(450.0, 480.0)
        .use_https_scheme(true)
        .incognito(true)
        .devtools(false)
        .on_navigation(is_page)
        .on_new_window(|_, _| NewWindowResponse::Deny)
        .build()
        .map(|_| ())
        .map_err(|_| "qa_window_unavailable".to_owned())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn owner_page_origin_and_static_assets_are_exact() {
        for page in [PAGE, WINDOWS_PAGE] {
            assert!(is_page(&Url::parse(page).unwrap()));
        }
        for page in [
            "https://agenteam-mail-qa.localhost/index.html?q=1",
            "http://agenteam-mail-qa.localhost/index.html",
            "https://agenteam-mail-qa.localhost.example/index.html",
            "https://agenteam-mail-qa.localhost/owner.js",
        ] {
            assert!(!is_page(&Url::parse(page).unwrap()));
        }
        for (method, label, path, expected) in [
            ("GET", LABEL, PAGE, StatusCode::OK),
            (
                "GET",
                LABEL,
                "agenteam-mail-qa://localhost/owner.js",
                StatusCode::OK,
            ),
            ("GET", "main", PAGE, StatusCode::NOT_FOUND),
            ("POST", LABEL, PAGE, StatusCode::NOT_FOUND),
            (
                "GET",
                LABEL,
                "agenteam-mail-qa://localhost/index.html?q=1",
                StatusCode::NOT_FOUND,
            ),
            (
                "GET",
                LABEL,
                "agenteam-mail-qa://localhost/secrets",
                StatusCode::NOT_FOUND,
            ),
        ] {
            let request = Request::builder()
                .method(method)
                .uri(path)
                .body(Vec::new())
                .unwrap();
            let response = serve(label, request);
            assert_eq!(response.status(), expected);
            assert_eq!(response.headers()[header::CACHE_CONTROL], "no-store");
        }
    }
}
