export default function createImageBody({ React, previewUrl, detailList }) {
  const { createElement: h, useState, useEffect } = React;

  function ImageBody({ file, base, info, t, route, failureKey, detailsKey, nativeFallback = true }) {
    const source = previewUrl(base, route, file);
    const [state, setState] = useState({});
    const current = state.source === source ? state : {};
    const details = info[detailsKey]?.details ?? [];
    useEffect(() => {
      if (state.source !== source || !state.failed || !nativeFallback) return;
      const controller = new AbortController();
      let objectUrl;
      const converted = previewUrl(base, route, file, { converted: "1" });
      fetch(converted, { credentials: "same-origin", signal: controller.signal })
        .then(async response => {
          if (!response.ok) throw new Error((await response.text()).slice(0, 1200) || `HTTP ${response.status}`);
          const width = Number(response.headers?.get("x-image-width"));
          const height = Number(response.headers?.get("x-image-height"));
          const sourceWidth = Number(response.headers?.get("x-image-source-width"));
          const sourceHeight = Number(response.headers?.get("x-image-source-height"));
          return { blob: await response.blob(), scaled: sourceWidth * sourceHeight > width * height && width > 0 && height > 0 };
        })
        .then(({ blob, scaled }) => {
          if (controller.signal.aborted) return;
          objectUrl = URL.createObjectURL(blob);
          setState(previous => previous.source === source ? { ...previous, blob: objectUrl, scaled } : previous);
        })
        .catch(error => {
          if (!controller.signal.aborted) setState(previous => previous.source === source ? { ...previous, error: error.message } : previous);
        });
      return () => { controller.abort(); if (objectUrl) URL.revokeObjectURL(objectUrl); };
    }, [source, state.source, state.failed, nativeFallback]);
    const failure = current.error || (current.failed && !nativeFallback ? t(failureKey) : undefined);
    return h("div", { className: "dpa-body" },
      failure ? h("p", { className: "dpa-notice" }, `${t(failureKey)} ${current.error || ""}`)
        : current.failed && !current.blob ? h("p", { className: "dpa-notice" }, t("loading"))
        : h("img", {
          className: "dpa-image",
          src: current.blob || source,
          alt: info.name ?? "",
          onError: () => setState(previous => previous.source === source && previous.blob
            ? { ...previous, error: t(failureKey) }
            : { source, failed: true }),
        }),
      current.scaled ? h("p", { className: "dpa-notice" }, t("imageScaled"))
        : route === "raster" && !failure && !current.failed ? h("p", { className: "dpa-notice" }, t("rasterPreviewHint")) : null,
      info[detailsKey]?.format === undefined ? null : h("div", { className: "dpa-section" }, t("rasterDetails")),
      detailList([[t("fontFormat"), info[detailsKey]?.format], ...details]));
  }

  return ImageBody;
}
