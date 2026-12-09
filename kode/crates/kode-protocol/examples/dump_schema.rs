fn main() {
    let schema = kode_protocol::schema::protocol_schema();
    println!("{}", serde_json::to_string_pretty(&schema).unwrap());
}
