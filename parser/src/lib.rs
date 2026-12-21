//! PyO3 entry point exposing zero-math-crate Rust primitives as `aira._aira_core`,
//! plus shared streaming modules reused by the standalone `aira-csv-inspect` binary.

pub mod generic_parser;
pub mod sketches;

#[cfg(any(test, feature = "pyo3"))]
mod cosine;
#[cfg(any(test, feature = "pyo3"))]
mod schema;
#[cfg(any(test, feature = "pyo3"))]
mod split_bench;
#[cfg(any(test, feature = "pyo3"))]
mod stream_csv;

#[cfg(feature = "pyo3")]
use pyo3::exceptions::PyValueError;
#[cfg(feature = "pyo3")]
use pyo3::prelude::*;
#[cfg(feature = "pyo3")]
use pyo3::types::PyDict;

#[cfg(feature = "pyo3")]
fn to_py_err(msg: String) -> PyErr {
    PyValueError::new_err(msg)
}

#[cfg(feature = "pyo3")]
#[pyclass(name = "VectorMatrix")]
struct PyVectorMatrix {
    inner: cosine::VectorMatrix,
}

#[cfg(feature = "pyo3")]
#[pymethods]
impl PyVectorMatrix {
    #[new]
    fn new(dim: usize) -> PyResult<Self> {
        Ok(Self {
            inner: cosine::VectorMatrix::new(dim).map_err(to_py_err)?,
        })
    }

    fn extend_rows(&mut self, rows: Vec<Vec<f32>>) -> PyResult<()> {
        self.inner.extend_rows(&rows).map_err(to_py_err)
    }

    fn __len__(&self) -> usize {
        self.inner.len()
    }

    #[getter]
    fn dim(&self) -> usize {
        self.inner.dim()
    }

    fn row(&self, idx: usize) -> PyResult<Vec<f32>> {
        self.inner.row(idx).map_err(to_py_err)
    }

    #[pyo3(signature = (query, k, parallel = true))]
    fn top_k(
        &self,
        py: Python<'_>,
        query: Vec<f32>,
        k: usize,
        parallel: bool,
    ) -> PyResult<Vec<(usize, f64)>> {
        py.allow_threads(|| self.inner.top_k(&query, k, parallel))
            .map_err(to_py_err)
    }
}

#[cfg(feature = "pyo3")]
#[pyfunction]
#[pyo3(signature = (a, b, *, zero_norm_value = 0.0, strict_zero_norm = false))]
fn cosine_similarity(
    a: Vec<f64>,
    b: Vec<f64>,
    zero_norm_value: f64,
    strict_zero_norm: bool,
) -> PyResult<f64> {
    cosine::cosine_similarity_f64(&a, &b, zero_norm_value, strict_zero_norm).map_err(to_py_err)
}

#[cfg(feature = "pyo3")]
#[pyfunction]
fn dot_unit_vectors(a: Vec<f64>, b: Vec<f64>) -> PyResult<f64> {
    cosine::dot_unit_f64(&a, &b).map_err(to_py_err)
}

#[cfg(feature = "pyo3")]
#[pyfunction]
fn l2_normalize(v: Vec<f32>) -> PyResult<Vec<f32>> {
    cosine::l2_normalize_f32(&v).map_err(to_py_err)
}

#[cfg(feature = "pyo3")]
#[pyfunction]
#[pyo3(signature = (query, corpus_flat, dim, k, parallel = true))]
fn cosine_top_k_scan(
    py: Python<'_>,
    query: Vec<f32>,
    corpus_flat: Vec<f32>,
    dim: usize,
    k: usize,
    parallel: bool,
) -> PyResult<Vec<(usize, f64)>> {
    py.allow_threads(|| cosine::cosine_top_k_scan(&query, &corpus_flat, dim, k, parallel))
        .map_err(to_py_err)
}

#[cfg(feature = "pyo3")]
#[pyfunction]
fn stream_analyze_csv(py: Python<'_>, path: String) -> PyResult<Py<PyDict>> {
    let summary = py
        .allow_threads(|| stream_csv::stream_analyze_path(&path))
        .map_err(to_py_err)?;

    let d = PyDict::new(py);
    d.set_item("source_mode", summary.source_mode)?;
    d.set_item("rows", summary.rows)?;
    d.set_item("null_counts", summary.null_counts.to_vec())?;
    d.set_item("embedded_comma_fields", summary.embedded_comma_fields)?;
    d.set_item("max_row_bytes", summary.max_row_bytes)?;
    d.set_item("min_date", summary.min_date)?;
    d.set_item("max_date", summary.max_date)?;
    d.set_item("by_year", summary.by_year)?;
    d.set_item("by_month", summary.by_month)?;
    d.set_item("by_country", summary.by_country)?;
    d.set_item("by_scheme", summary.by_scheme)?;
    d.set_item("by_tld", summary.by_tld)?;
    d.set_item("phone1_ext", summary.phone1_ext)?;
    d.set_item("phone2_ext", summary.phone2_ext)?;
    d.set_item("email_matches_website", summary.email_matches_website)?;
    d.set_item(
        "approx_distinct_customer_id",
        summary.approx_distinct_customer_id,
    )?;
    d.set_item("approx_distinct_email", summary.approx_distinct_email)?;
    d.set_item("approx_distinct_city", summary.approx_distinct_city)?;
    d.set_item("approx_distinct_company", summary.approx_distinct_company)?;
    d.set_item(
        "approx_distinct_email_domain",
        summary.approx_distinct_email_domain,
    )?;
    d.set_item("top_email_domains", summary.top_email_domains)?;
    d.set_item("top_cities", summary.top_cities)?;
    d.set_item("top_companies", summary.top_companies)?;
    d.set_item("elapsed_ms", summary.elapsed_ms)?;
    Ok(d.unbind())
}

#[cfg(feature = "pyo3")]
#[pyfunction]
fn extract_zip_csv(py: Python<'_>, zip_path: String, out_csv_path: String) -> PyResult<u64> {
    py.allow_threads(|| stream_csv::extract_zip_csv_streaming(&zip_path, &out_csv_path))
        .map_err(to_py_err)
}

#[cfg(feature = "pyo3")]
fn split_agg_to_dict(py: Python<'_>, agg: split_bench::SplitAgg) -> PyResult<Py<PyDict>> {
    let d = PyDict::new(py);
    d.set_item("rows", agg.rows)?;
    d.set_item("embedded_comma_fields", agg.embedded_comma_fields)?;
    d.set_item("phone1_ext", agg.phone1_ext)?;
    d.set_item("by_country", agg.by_country)?;
    d.set_item("elapsed_ms", agg.elapsed_ms)?;
    d.set_item("chunks_used", agg.chunks_used)?;
    Ok(d.unbind())
}

#[cfg(feature = "pyo3")]
#[pyfunction]
fn bench_virtual_byte_ranges(
    py: Python<'_>,
    csv_path: String,
    num_chunks: usize,
) -> PyResult<Py<PyDict>> {
    let agg = py
        .allow_threads(|| split_bench::parse_virtual_byte_ranges(&csv_path, num_chunks))
        .map_err(to_py_err)?;
    split_agg_to_dict(py, agg)
}

#[cfg(feature = "pyo3")]
#[pyfunction]
#[pyo3(signature = (csv_path, batch_rows = 4096, channel_cap = 8))]
fn bench_ring_buffer(
    py: Python<'_>,
    csv_path: String,
    batch_rows: usize,
    channel_cap: usize,
) -> PyResult<Py<PyDict>> {
    let agg = py
        .allow_threads(|| split_bench::parse_ring_buffer_parallel(&csv_path, batch_rows, channel_cap))
        .map_err(to_py_err)?;
    split_agg_to_dict(py, agg)
}

#[cfg(feature = "pyo3")]
#[pyfunction]
fn rust_engine_info(py: Python<'_>) -> PyResult<Py<PyDict>> {
    let d = PyDict::new(py);
    d.set_item("crate", "aira-core")?;
    d.set_item("profile", if cfg!(debug_assertions) { "debug" } else { "release" })?;
    d.set_item("rayon_threads", rayon::current_num_threads())?;
    d.set_item("math_crates", Vec::<String>::new())?;
    Ok(d.unbind())
}

#[cfg(feature = "pyo3")]
#[pymodule]
#[pyo3(name = "_aira_core")]
fn _aira_core(m: &Bound<'_, PyModule>) -> PyResult<()> {
    m.add_class::<PyVectorMatrix>()?;
    m.add_function(wrap_pyfunction!(cosine_similarity, m)?)?;
    m.add_function(wrap_pyfunction!(dot_unit_vectors, m)?)?;
    m.add_function(wrap_pyfunction!(l2_normalize, m)?)?;
    m.add_function(wrap_pyfunction!(cosine_top_k_scan, m)?)?;
    m.add_function(wrap_pyfunction!(stream_analyze_csv, m)?)?;
    m.add_function(wrap_pyfunction!(extract_zip_csv, m)?)?;
    m.add_function(wrap_pyfunction!(bench_virtual_byte_ranges, m)?)?;
    m.add_function(wrap_pyfunction!(bench_ring_buffer, m)?)?;
    m.add_function(wrap_pyfunction!(rust_engine_info, m)?)?;
    Ok(())
}
