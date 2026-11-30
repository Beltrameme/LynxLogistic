import React, { useEffect, useState } from "react";
import { useNavigate } from "react-router-dom";
import { ThemeToggle } from "../components/ui/ThemeToggle";

const pageStyle = {
  minHeight: "100vh",
  background:
    "radial-gradient(circle at top left, rgba(37, 99, 235, 0.18), transparent 28%), radial-gradient(circle at bottom right, rgba(16, 185, 129, 0.12), transparent 24%), var(--background)",
  color: "var(--text-primary)",
  transition: "background var(--transition-base), color var(--transition-base)",
  display: "flex",
  alignItems: "center",
  justifyContent: "center",
  padding: "24px",
  position: "relative",
  overflow: "hidden",
};

const toggleWrapperStyle = {
  position: "absolute",
  top: "24px",
  right: "24px",
  zIndex: 10,
};

const gridStyle = {
  width: "100%",
  maxWidth: "1180px",
  display: "grid",
  gridTemplateColumns: "1.1fr 0.9fr",
  gap: "28px",
  alignItems: "stretch",
};

const panelStyle = {
  border: "1px solid var(--border)",
  borderRadius: "24px",
  background: "var(--surface)",
  boxShadow: "var(--shadow)",
  backdropFilter: "var(--glass)",
  WebkitBackdropFilter: "var(--glass)",
};

const heroStyle = {
  ...panelStyle,
  padding: "40px",
  display: "flex",
  flexDirection: "column",
  justifyContent: "space-between",
  minHeight: "600px",
};

const formCardStyle = {
  ...panelStyle,
  padding: "32px",
  width: "100%",
  maxWidth: "460px",
  marginLeft: "auto",
  minHeight: "600px",
  display: "flex",
  flexDirection: "column",
  justifyContent: "center",
};

const badgeStyle = {
  display: "inline-flex",
  alignItems: "center",
  gap: "8px",
  alignSelf: "flex-start",
  padding: "8px 12px",
  borderRadius: "999px",
  border: "1px solid var(--border)",
  background: "var(--primary-soft)",
  color: "var(--text-primary)",
  fontSize: "13px",
  fontWeight: 600,
};

const titleStyle = {
  margin: "18px 0 14px 0",
  fontSize: "clamp(34px, 5vw, 56px)",
  lineHeight: 1.02,
  letterSpacing: "-0.03em",
  fontWeight: 800,
};

const subtitleStyle = {
  margin: 0,
  maxWidth: "560px",
  color: "var(--text-secondary)",
  fontSize: "16px",
  lineHeight: 1.65,
};

const statsGridStyle = {
  display: "grid",
  gridTemplateColumns: "repeat(3, minmax(0, 1fr))",
  gap: "14px",
  marginTop: "28px",
};

const statCardStyle = {
  border: "1px solid var(--border)",
  borderRadius: "18px",
  background: "rgba(255,255,255,0.04)",
  padding: "18px",
};

const formHeaderTitleStyle = {
  margin: 0,
  fontSize: "30px",
  fontWeight: 800,
  letterSpacing: "-0.02em",
};

const formHeaderTextStyle = {
  marginTop: "10px",
  marginBottom: "28px",
  color: "var(--text-secondary)",
  lineHeight: 1.6,
};

const labelStyle = {
  display: "block",
  fontSize: "14px",
  fontWeight: 600,
  marginBottom: "8px",
  color: "var(--text-primary)",
};

const inputStyle = {
  width: "100%",
  padding: "14px 16px",
  borderRadius: "16px",
  border: "1px solid var(--border)",
  outline: "none",
  background: "var(--surface-alt)",
  color: "var(--text-primary)",
  fontSize: "15px",
  transition: "all var(--transition-base)",
  marginBottom: "18px",
};

const helperStyle = {
  marginTop: "6px",
  marginBottom: "20px",
  color: "var(--text-secondary)",
  fontSize: "13px",
};

const buttonStyle = {
  width: "100%",
  border: "none",
  borderRadius: "16px",
  padding: "14px 18px",
  cursor: "pointer",
  background: "var(--primary)",
  color: "#ffffff",
  fontSize: "15px",
  fontWeight: 700,
  boxShadow: "var(--shadow)",
  transition: "transform var(--transition-base), opacity var(--transition-base)",
};

const footerTextStyle = {
  marginTop: "18px",
  textAlign: "center",
  color: "var(--text-secondary)",
  fontSize: "13px",
  lineHeight: 1.6,
};

const errorStyle = {
  marginBottom: "18px",
  padding: "12px 14px",
  borderRadius: "14px",
  border: "1px solid rgba(239, 68, 68, 0.24)",
  background: "rgba(239, 68, 68, 0.10)",
  color: "var(--text-primary)",
  fontSize: "14px",
};

const Login = () => {
  const [username, setUsername] = useState("");
  const [password, setPassword] = useState("");
  const [rol, setRol] = useState("");
  const [loading, setLoading] = useState(false);
  const [errorMessage, setErrorMessage] = useState("");

  const navigate = useNavigate();

  useEffect(() => {
    if (!rol) return;

    const r = (rol || "").toUpperCase();

    if (r === "ADMIN") {
      navigate("/admin", { replace: true });
    } else if (r === "DRIVER") {
      navigate("/driver", { replace: true });
    } else if (r === "SELLER") {
      navigate("/seller", { replace: true });
    } else {
      console.log("Rol no reconocido:", rol);
    }
  }, [rol, navigate]);

  const handleLogin = async (e) => {
    e.preventDefault();
    setLoading(true);
    setErrorMessage("");

    try {
      const res = await fetch(`${process.env.REACT_APP_BASE_URL}/v2/auth/login`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ username, password }),
      });

      const data = await res.json();

      if (!res.ok || !data?.user) {
        throw new Error(data?.error || "Login fallido");
      }

      const { rol: rolFromDB, username: userNameFromDB } = data.user;
      const rolUpper = (rolFromDB || "").toUpperCase();

      localStorage.setItem("rol", rolUpper);
      localStorage.setItem("username", userNameFromDB);

      setRol(rolUpper);
    } catch (err) {
      console.error(err);
      setErrorMessage("Usuario o contraseña incorrectos.");
    } finally {
      setLoading(false);
    }
  };

  return (
    <div style={pageStyle}>
      <div style={toggleWrapperStyle}>
        <ThemeToggle />
      </div>

      <div
        style={gridStyle}
        className="login-grid"
      >
        <section style={heroStyle}>
          <div>
            <div style={badgeStyle}>
              <span>●</span>
              <span>Command Center Logístico</span>
            </div>

            <h1 style={titleStyle}>
              WynFlex
              <br />
              Admin Platform
            </h1>

            <p style={subtitleStyle}>
              Un acceso más claro, moderno y escalable para operar sellers,
              choferes, envíos, precios y métricas desde un mismo lugar.
            </p>
          </div>

          <div style={statsGridStyle}>
            <div style={statCardStyle}>
              <div style={{ fontSize: "13px", color: "var(--text-secondary)", marginBottom: "8px" }}>
                Operación
              </div>
              <div style={{ fontSize: "26px", fontWeight: 800 }}>24/7</div>
            </div>

            <div style={statCardStyle}>
              <div style={{ fontSize: "13px", color: "var(--text-secondary)", marginBottom: "8px" }}>
                Visibilidad
              </div>
              <div style={{ fontSize: "26px", fontWeight: 800 }}>Full</div>
            </div>

            <div style={statCardStyle}>
              <div style={{ fontSize: "13px", color: "var(--text-secondary)", marginBottom: "8px" }}>
                Escalabilidad
              </div>
              <div style={{ fontSize: "26px", fontWeight: 800 }}>Ready</div>
            </div>
          </div>
        </section>

        <section style={formCardStyle}>
          <div>
            <h2 style={formHeaderTitleStyle}>Iniciar sesión</h2>
            <p style={formHeaderTextStyle}>
              Ingresá con tu usuario para acceder al panel correspondiente según tu rol.
            </p>

            <form onSubmit={handleLogin}>
              {errorMessage ? <div style={errorStyle}>{errorMessage}</div> : null}

              <label style={labelStyle} htmlFor="username">
                Usuario
              </label>
              <input
                id="username"
                type="text"
                placeholder="Ingresá tu usuario"
                value={username}
                onChange={(e) => setUsername(e.target.value)}
                style={inputStyle}
              />

              <label style={labelStyle} htmlFor="password">
                Contraseña
              </label>
              <input
                id="password"
                type="password"
                placeholder="Ingresá tu contraseña"
                value={password}
                onChange={(e) => setPassword(e.target.value)}
                style={inputStyle}
              />

              <div style={helperStyle}>
                Acceso para admin, sellers y choferes.
              </div>

              <button
                type="submit"
                disabled={loading}
                style={{
                  ...buttonStyle,
                  opacity: loading ? 0.7 : 1,
                  transform: loading ? "scale(0.995)" : "scale(1)",
                }}
              >
                {loading ? "Ingresando..." : "Entrar"}
              </button>
            </form>

            <div style={footerTextStyle}>
              WynFlex is powered by Lynx.
            </div>
          </div>
        </section>
      </div>

      <style>
        {`
          .login-grid {
            grid-template-columns: 1.1fr 0.9fr;
          }

          @media (max-width: 980px) {
            .login-grid {
              grid-template-columns: 1fr;
            }
          }

          @media (max-width: 980px) {
            .login-grid section:first-child {
              min-height: auto !important;
            }
          }

          @media (max-width: 980px) {
            .login-grid section:last-child {
              min-height: auto !important;
              max-width: 100% !important;
            }
          }
        `}
      </style>
    </div>
  );
};

export default Login;