from http.server import HTTPServer, SimpleHTTPRequestHandler

class COOP_COEP_Handler(SimpleHTTPRequestHandler):
    def end_headers(self):
        # マルチスレッドWasm（SharedArrayBuffer）に必要なヘッダーを強制付与
        self.send_header("Cross-Origin-Opener-Policy", "same-origin")
        self.send_header("Cross-Origin-Embedder-Policy", "require-corp")
        super().end_headers()

if __name__ == "__main__":
    print("Starting server on http://localhost:5500 with COOP/COEP headers...")
    httpd = HTTPServer(("localhost", 5500), COOP_COEP_Handler)
    httpd.serve_forever()